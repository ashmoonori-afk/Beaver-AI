import { describe, expect, it } from 'vitest';

import { renderModels, type ModelListRow } from '../models.js';

const row: ModelListRow = {
  id: 'provider/profile',
  provider: 'provider',
  model: 'model-1',
  family: 'other',
  default: false,
  providerDefault: false,
  promptPreset: null,
  qualityTier: 'frontier',
  movingAlias: true,
  orchestratorEligible: true,
  orchestratorPriority: 75,
};

describe('renderModels', () => {
  it('renders explicit fallback markers for non-default profiles without a preset', () => {
    const output = renderModels([row]);
    expect(output).toContain('  -');
    expect(output).toContain('provider/profile');
    expect(output).toContain('frontier · moving alias · orchestrator:75');
    expect(output.endsWith('  -')).toBe(true);
  });

  it('renders JSON without terminal decoration', () => {
    expect(JSON.parse(renderModels([row], true))).toEqual([row]);
  });
});
