import { canonicalJson, type RunInspection } from '@beaver-ai/core';

export type InspectionSection =
  | 'all'
  | 'summary'
  | 'routes'
  | 'context'
  | 'evidence'
  | 'checkpoints'
  | 'cost'
  | 'events';

export type InspectionView = RunInspection | Readonly<Record<string, unknown>>;

/** Select once, then feed the exact same immutable view to either renderer. */
export function selectInspectionView(
  inspection: RunInspection,
  section: InspectionSection,
): InspectionView {
  switch (section) {
    case 'all':
      return inspection;
    case 'summary':
      return Object.freeze({
        schemaVersion: inspection.schemaVersion,
        redaction: inspection.redaction,
        run: inspection.run,
        costSummary: inspection.costSummary,
      });
    case 'routes':
      return Object.freeze({
        schemaVersion: inspection.schemaVersion,
        run: inspection.run,
        catalogs: inspection.catalogs,
        routes: inspection.routes,
        invocations: inspection.invocations,
        invocationSnapshots: inspection.invocationSnapshots,
      });
    case 'context':
      return Object.freeze({
        schemaVersion: inspection.schemaVersion,
        run: inspection.run,
        prompts: inspection.prompts,
        contexts: inspection.contexts,
      });
    case 'evidence':
      return Object.freeze({
        schemaVersion: inspection.schemaVersion,
        run: inspection.run,
        evidenceBundles: inspection.evidenceBundles,
        verificationResults: inspection.verificationResults,
        reviewVerdicts: inspection.reviewVerdicts,
        artifacts: inspection.artifacts,
        effects: inspection.effects,
      });
    case 'checkpoints':
      return Object.freeze({
        schemaVersion: inspection.schemaVersion,
        run: inspection.run,
        checkpoints: inspection.checkpoints,
      });
    case 'cost':
      return Object.freeze({
        schemaVersion: inspection.schemaVersion,
        run: inspection.run,
        costs: inspection.costs,
        usageObservations: inspection.usageObservations,
        invocationCostReceipts: inspection.invocationCostReceipts,
        costSummary: inspection.costSummary,
      });
    case 'events':
      return Object.freeze({
        schemaVersion: inspection.schemaVersion,
        run: inspection.run,
        events: inspection.events,
        causation: inspection.causation,
      });
  }
}

/**
 * Human output stays lossless: the JSON block is the same selected projection
 * rendered by `--json`, with a compact heading added for terminal scanning.
 */
export function renderInspectionHuman(view: InspectionView): string {
  const run = (view as unknown as Record<string, unknown>)['run'] as
    | { runId?: unknown; status?: unknown }
    | undefined;
  const runId = typeof run?.runId === 'string' ? run.runId : 'unknown';
  const status = typeof run?.status === 'string' ? run.status : 'unknown';
  const canonical = canonicalJson(view);
  return `inspect: ${runId} · ${status}\nprojection:\n${JSON.stringify(JSON.parse(canonical), null, 2)}`;
}

export function renderInspectionJson(view: InspectionView): string {
  return canonicalJson(view);
}
