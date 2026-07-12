import { createHash } from 'node:crypto';

const Z_TWO_SIDED_95 = 1.959963984540054;
const Z_ONE_SIDED_95 = 1.6448536269514722;
const ALPHA_ONE_SIDED_95 = 0.05;

export interface Interval {
  readonly lower: number;
  readonly upper: number;
}

export interface RateEstimate {
  readonly numerator: number;
  readonly denominator: number;
  readonly estimate: number | null;
  readonly wilsonTwoSided95: Interval | null;
  readonly wilsonOneSided95: Interval | null;
  readonly exactBoundaryOneSided95: Interval | null;
}

function assertBinomialCounts(successes: number, total: number): void {
  if (!Number.isSafeInteger(successes) || !Number.isSafeInteger(total)) {
    throw new RangeError('binomial counts must be safe integers');
  }
  if (total < 0 || successes < 0 || successes > total) {
    throw new RangeError('binomial counts must satisfy 0 <= successes <= total');
  }
}

function wilson(successes: number, total: number, z: number): Interval | null {
  assertBinomialCounts(successes, total);
  if (total === 0) return null;
  const proportion = successes / total;
  const zSquared = z * z;
  const denominator = 1 + zSquared / total;
  const center = (proportion + zSquared / (2 * total)) / denominator;
  const halfWidth =
    (z * Math.sqrt((proportion * (1 - proportion)) / total + zSquared / (4 * total * total))) /
    denominator;
  return {
    lower: Math.max(0, center - halfWidth),
    upper: Math.min(1, center + halfWidth),
  };
}

export function wilsonTwoSided95(successes: number, total: number): Interval | null {
  return wilson(successes, total, Z_TWO_SIDED_95);
}

export function wilsonOneSided95(successes: number, total: number): Interval | null {
  return wilson(successes, total, Z_ONE_SIDED_95);
}

/** Exact one-sided 95% upper bound when zero events were observed. */
export function zeroHitExactUpper95(total: number): number | null {
  assertBinomialCounts(0, total);
  return total === 0 ? null : 1 - Math.pow(ALPHA_ONE_SIDED_95, 1 / total);
}

/** Exact one-sided 95% lower bound when every observation was an event. */
export function allHitExactLower95(total: number): number | null {
  assertBinomialCounts(total, total);
  return total === 0 ? null : Math.pow(ALPHA_ONE_SIDED_95, 1 / total);
}

export function rateEstimate(successes: number, total: number): RateEstimate {
  assertBinomialCounts(successes, total);
  const exactBoundaryOneSided95 =
    total === 0
      ? null
      : successes === 0
        ? { lower: 0, upper: zeroHitExactUpper95(total) as number }
        : successes === total
          ? { lower: allHitExactLower95(total) as number, upper: 1 }
          : null;
  return {
    numerator: successes,
    denominator: total,
    estimate: total === 0 ? null : successes / total,
    wilsonTwoSided95: wilsonTwoSided95(successes, total),
    wilsonOneSided95: wilsonOneSided95(successes, total),
    exactBoundaryOneSided95,
  };
}

export interface PairedBootstrapEstimate {
  readonly method: 'deterministic-family-cluster-bootstrap-percentile/v1';
  readonly clusterCount: number;
  readonly bootstrapSamples: number;
  readonly seed: string;
  readonly pointEstimate: number | null;
  readonly interval95: Interval | null;
}

function makePrng(seed: string): () => number {
  const digest = createHash('sha256').update(seed, 'utf8').digest();
  let state = digest.readUInt32BE(0) || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(sorted: readonly number[], probability: number): number {
  const position = (sorted.length - 1) * probability;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.ceil(position);
  const lower = sorted[lowerIndex] as number;
  const upper = sorted[upperIndex] as number;
  return lower + (upper - lower) * (position - lowerIndex);
}

export function pairedFamilyClusterBootstrap(
  clusterDifferences: readonly number[],
  options: { readonly seed: string; readonly samples?: number },
): PairedBootstrapEstimate {
  if (clusterDifferences.some((value) => !Number.isFinite(value) || value < -2 || value > 2)) {
    throw new RangeError('paired binary contrast values must be finite values in [-2, 2]');
  }
  const samples = options.samples ?? 2_000;
  if (!Number.isSafeInteger(samples) || samples < 1) {
    throw new RangeError('bootstrap samples must be a positive safe integer');
  }
  if (clusterDifferences.length === 0) {
    return {
      method: 'deterministic-family-cluster-bootstrap-percentile/v1',
      clusterCount: 0,
      bootstrapSamples: samples,
      seed: options.seed,
      pointEstimate: null,
      interval95: null,
    };
  }

  const random = makePrng(options.seed);
  const estimates: number[] = [];
  for (let sample = 0; sample < samples; sample += 1) {
    let sum = 0;
    for (let draw = 0; draw < clusterDifferences.length; draw += 1) {
      const index = Math.floor(random() * clusterDifferences.length);
      sum += clusterDifferences[index] as number;
    }
    estimates.push(sum / clusterDifferences.length);
  }
  estimates.sort((left, right) => left - right);

  return {
    method: 'deterministic-family-cluster-bootstrap-percentile/v1',
    clusterCount: clusterDifferences.length,
    bootstrapSamples: samples,
    seed: options.seed,
    pointEstimate: mean(clusterDifferences),
    interval95: {
      lower: percentile(estimates, 0.025),
      upper: percentile(estimates, 0.975),
    },
  };
}
