import { describe, expect, it } from 'vitest';

import {
  pairedFamilyClusterBootstrap,
  rateEstimate,
  wilsonOneSided95,
  wilsonTwoSided95,
  zeroHitExactUpper95,
} from './statistics.js';

describe('evaluation statistics', () => {
  it('reports exact boundary bounds for zero observed events', () => {
    expect(zeroHitExactUpper95(60)).toBeCloseTo(0.0487, 4);
    expect(zeroHitExactUpper95(299)).toBeCloseTo(0.01, 3);
    expect(rateEstimate(0, 60).exactBoundaryOneSided95?.upper).toBeCloseTo(0.0487, 4);
  });

  it('reports two-sided and one-sided Wilson 95% intervals with exact counts', () => {
    const estimate = rateEstimate(7, 60);

    expect(estimate.numerator).toBe(7);
    expect(estimate.denominator).toBe(60);
    expect(estimate.estimate).toBeCloseTo(7 / 60);
    expect(estimate.wilsonTwoSided95).toEqual(wilsonTwoSided95(7, 60));
    expect(estimate.wilsonOneSided95).toEqual(wilsonOneSided95(7, 60));
    expect(estimate.wilsonOneSided95!.lower).toBeGreaterThan(estimate.wilsonTwoSided95!.lower);
    expect(estimate.wilsonOneSided95!.upper).toBeLessThan(estimate.wilsonTwoSided95!.upper);
  });

  it('does not invent an estimate for an empty denominator', () => {
    expect(rateEstimate(0, 0)).toEqual({
      numerator: 0,
      denominator: 0,
      estimate: null,
      wilsonTwoSided95: null,
      wilsonOneSided95: null,
      exactBoundaryOneSided95: null,
    });
  });

  it('makes family-cluster bootstrap output deterministic for a frozen seed', () => {
    const first = pairedFamilyClusterBootstrap([-1, 0, 1, 1], {
      seed: 'preregistered-seed',
      samples: 500,
    });
    const second = pairedFamilyClusterBootstrap([-1, 0, 1, 1], {
      seed: 'preregistered-seed',
      samples: 500,
    });

    expect(first).toEqual(second);
    expect(first.clusterCount).toBe(4);
    expect(first.pointEstimate).toBe(0.25);
  });
});
