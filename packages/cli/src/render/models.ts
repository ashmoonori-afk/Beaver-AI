import type { PromptPresetRegistry, ResolvedModelProfile } from '@beaver-ai/core';

export interface ModelListRow {
  id: string;
  provider: string;
  model: string;
  family: string;
  /** Global fallback when no explicit, task, or role route is configured. */
  default: boolean;
  /** Provider-only selectors resolve to this profile. */
  providerDefault: boolean;
  /** Fully resolved preset id after profile metadata and family matching. */
  promptPreset: string | null;
  qualityTier: ResolvedModelProfile['qualityTier'];
  movingAlias: boolean;
  orchestratorEligible: boolean;
  orchestratorPriority: number;
}

export function summarizeModelProfiles(
  profiles: readonly ResolvedModelProfile[],
  defaultProfileId: string,
  promptPresets: PromptPresetRegistry,
): ModelListRow[] {
  return profiles.map((profile) => ({
    id: profile.id,
    provider: profile.provider,
    model: profile.model,
    family: profile.family,
    default: profile.id === defaultProfileId,
    providerDefault: profile.defaultForProvider,
    promptPreset: promptPresets.resolve(profile)?.id ?? null,
    qualityTier: profile.qualityTier,
    movingAlias: profile.movingAlias,
    orchestratorEligible: profile.orchestratorEligible,
    orchestratorPriority: profile.orchestratorPriority,
  }));
}

function width(values: readonly string[], heading: string): number {
  return Math.max(heading.length, ...values.map((value) => value.length));
}

function defaultLabel(row: ModelListRow): string {
  if (row.default && row.providerDefault) return 'global+provider';
  if (row.default) return 'global';
  if (row.providerDefault) return 'provider';
  return '-';
}

function capabilityLabel(row: ModelListRow): string {
  const alias = row.movingAlias ? ' · moving alias' : '';
  const orchestrator = row.orchestratorEligible
    ? ` · orchestrator:${row.orchestratorPriority}`
    : '';
  return `${row.qualityTier}${alias}${orchestrator}`;
}

export function renderModels(rows: readonly ModelListRow[], json = false): string {
  if (json) return JSON.stringify(rows);

  if (rows.length === 0) return 'models: no profiles registered';

  const defaultLabels = rows.map(defaultLabel);
  const widths = {
    default: width(defaultLabels, 'default'),
    id: width(
      rows.map((row) => row.id),
      'profile id',
    ),
    provider: width(
      rows.map((row) => row.provider),
      'provider',
    ),
    model: width(
      rows.map((row) => row.model),
      'model',
    ),
    family: width(
      rows.map((row) => row.family),
      'family',
    ),
    capability: width(rows.map(capabilityLabel), 'capability'),
  };

  const lines = [`models: ${rows.length} profiles`];
  lines.push(
    `  ${'default'.padEnd(widths.default)}  ${'profile id'.padEnd(widths.id)}  ${'provider'.padEnd(widths.provider)}  ${'model'.padEnd(widths.model)}  ${'family'.padEnd(widths.family)}  ${'capability'.padEnd(widths.capability)}  prompt preset`,
  );
  for (const [index, row] of rows.entries()) {
    lines.push(
      `  ${defaultLabels[index]!.padEnd(widths.default)}  ${row.id.padEnd(widths.id)}  ${row.provider.padEnd(widths.provider)}  ${row.model.padEnd(widths.model)}  ${row.family.padEnd(widths.family)}  ${capabilityLabel(row).padEnd(widths.capability)}  ${row.promptPreset ?? '-'}`,
    );
  }
  return lines.join('\n');
}
