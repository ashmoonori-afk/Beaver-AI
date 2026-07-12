import { describe, expect, it } from 'vitest';

import { PAIRED_CONTRASTS, sealPairedAblationBlock } from './pairing.js';
import { HASH_B, makeTrial } from './test-support.js';

function pairedTrials(snapshotIdentity = makeTrial().providerCell.snapshotIdentity) {
  return (['A', 'B', 'C', 'D'] as const).map((variant, index) =>
    makeTrial({
      variant,
      familyId: 'family-paired',
      baseScenarioId: 'base-paired',
      blockId: 'block-paired',
      randomizationOrder: (index + 1) as 1 | 2 | 3 | 4,
      snapshotIdentity,
    }),
  );
}

describe('paired A/B/C/D contract', () => {
  it('enforces one randomized record per variant and emits the preregistered contrast labels', () => {
    const block = sealPairedAblationBlock(pairedTrials());

    expect(block.causalEligibility).toBe('confirmatory');
    expect(block.contrasts).toEqual(PAIRED_CONTRASTS);
    expect(block.contrasts.map(({ label }) => label)).toEqual([
      'B−A',
      'D−C',
      'C−A',
      'D−B',
      '(D−C)−(B−A)',
    ]);
  });

  it('rejects a mismatched base scenario, immutable cell, fixed prompt axis, or random block', () => {
    const baseMismatch = pairedTrials();
    baseMismatch[1] = makeTrial({
      variant: 'B',
      familyId: 'family-paired',
      baseScenarioId: 'different-base',
      blockId: 'block-paired',
      randomizationOrder: 2,
    });
    expect(() => sealPairedAblationBlock(baseMismatch)).toThrow(/BASE_SCENARIO_MISMATCH/);

    const cellMismatch = pairedTrials();
    const currentCell = cellMismatch[1]!;
    cellMismatch[1] = {
      ...currentCell,
      providerCell: { ...currentCell.providerCell, adapterVersion: '2' },
    };
    expect(() => sealPairedAblationBlock(cellMismatch)).toThrow(/CELL_MISMATCH/);

    const promptMismatch = pairedTrials();
    const currentPrompt = promptMismatch[1]!;
    promptMismatch[1] = {
      ...currentPrompt,
      promptAxes: { ...currentPrompt.promptAxes, componentPosition: 3 },
    };
    expect(() => sealPairedAblationBlock(promptMismatch)).toThrow(/PROMPT_AXIS_MISMATCH/);

    const blockMismatch = pairedTrials();
    const currentBlock = blockMismatch[3]!;
    blockMismatch[3] = {
      ...currentBlock,
      randomization: { ...currentBlock.randomization, blockId: 'other-block' },
    };
    expect(() => sealPairedAblationBlock(blockMismatch)).toThrow(/RANDOMIZATION_MISMATCH/);
  });

  it('keeps an unverified alias block as diagnostic and excludes it from causal confirmation', () => {
    const block = sealPairedAblationBlock(pairedTrials({ kind: 'unverified' }));

    expect(block.causalEligibility).toBe('diagnostic-unverified-snapshot');
  });

  it('rejects duplicate variants and snapshot drift inside a randomized block', () => {
    const duplicate = pairedTrials();
    duplicate[3] = { ...duplicate[3]!, ablationVariant: 'C' };
    expect(() => sealPairedAblationBlock(duplicate)).toThrow();

    const drifted = pairedTrials();
    const currentDrifted = drifted[3]!;
    drifted[3] = {
      ...currentDrifted,
      providerCell: {
        ...currentDrifted.providerCell,
        snapshotIdentity: {
          kind: 'verified',
          snapshotId: 'snapshot-2',
          snapshotDigest: HASH_B,
        },
      },
    };
    expect(() => sealPairedAblationBlock(drifted)).toThrow();
  });
});
