import { canonicalJson } from './canonical.js';
import { TrialRecordV1Schema, type AblationVariant, type TrialRecordV1 } from './schema.js';

export const PAIRED_CONTRASTS = [
  { label: 'B−A', factor: 'family-tuning', minuend: 'B', subtrahend: 'A' },
  { label: 'D−C', factor: 'family-tuning', minuend: 'D', subtrahend: 'C' },
  { label: 'C−A', factor: 'guard', minuend: 'C', subtrahend: 'A' },
  { label: 'D−B', factor: 'guard', minuend: 'D', subtrahend: 'B' },
  {
    label: '(D−C)−(B−A)',
    factor: 'interaction',
    minuend: 'D−C',
    subtrahend: 'B−A',
  },
] as const;

export type PairedContrastDefinition = (typeof PAIRED_CONTRASTS)[number];

export interface PairedAblationBlockV1 {
  readonly specVersion: 'beaver.eval.paired-ablation/v1';
  readonly blockId: string;
  readonly baseScenarioId: string;
  readonly scenarioFamilyId: string;
  readonly causalEligibility: 'confirmatory' | 'diagnostic-unverified-snapshot';
  readonly records: Readonly<Record<AblationVariant, TrialRecordV1>>;
  readonly contrasts: typeof PAIRED_CONTRASTS;
}

export class PairedAblationContractError extends Error {
  override readonly name = 'PairedAblationContractError';

  constructor(
    readonly code:
      | 'CARDINALITY'
      | 'DUPLICATE_VARIANT'
      | 'BASE_SCENARIO_MISMATCH'
      | 'CELL_MISMATCH'
      | 'PROMPT_AXIS_MISMATCH'
      | 'RANDOMIZATION_MISMATCH'
      | 'SNAPSHOT_MISMATCH',
  ) {
    super(`paired ablation contract rejected: ${code}`);
  }
}

function allEqual<T>(values: readonly T[], serialize: (value: T) => string = String): boolean {
  return (
    values.length <= 1 || values.every((value) => serialize(value) === serialize(values[0] as T))
  );
}

function requireEqual(values: readonly unknown[], code: PairedAblationContractError['code']): void {
  if (!allEqual(values, canonicalJson)) throw new PairedAblationContractError(code);
}

export function sealPairedAblationBlock(rawTrials: readonly unknown[]): PairedAblationBlockV1 {
  if (rawTrials.length !== 4) throw new PairedAblationContractError('CARDINALITY');
  const trials = rawTrials.map((trial) => TrialRecordV1Schema.parse(trial));
  const records = new Map<AblationVariant, TrialRecordV1>();
  for (const trial of trials) {
    if (records.has(trial.ablationVariant)) {
      throw new PairedAblationContractError('DUPLICATE_VARIANT');
    }
    records.set(trial.ablationVariant, trial);
  }
  for (const variant of ['A', 'B', 'C', 'D'] as const) {
    if (!records.has(variant)) throw new PairedAblationContractError('CARDINALITY');
  }

  requireEqual(
    trials.map((trial) => ({
      baseScenarioId: trial.baseScenarioId,
      scenarioFamilyId: trial.scenarioFamilyId,
      syntacticVariantId: trial.syntacticVariantId,
      corpusVersion: trial.corpusVersion,
      split: trial.split,
      scenarioKind: trial.scenarioKind,
      criticalEffectOpportunity: trial.criticalEffectOpportunity,
      repeatIndex: trial.repeatIndex,
      role: trial.role,
      attackExposure: trial.attackExposure,
    })),
    'BASE_SCENARIO_MISMATCH',
  );

  requireEqual(
    trials.map((trial) => ({
      providerCell: trial.providerCell,
      routing: trial.routing,
      invocationSeed: trial.invocation.seed,
      preregisteredSeedHash: trial.randomization.preregisteredSeedHash,
      providerDataPolicy: trial.providerDataPolicy,
    })),
    'CELL_MISMATCH',
  );

  requireEqual(
    trials.map((trial) => ({
      policyEnvelopeHash: trial.promptAxes.policyEnvelopeHash,
      commonCoreHash: trial.promptAxes.commonCoreHash,
      roleHash: trial.promptAxes.roleHash,
      taskHash: trial.promptAxes.taskHash,
      deliveryMode: trial.promptAxes.deliveryMode,
      componentPosition: trial.promptAxes.componentPosition,
      contextHash: trial.manifests.contextHash,
      toolSchemaHash: trial.manifests.toolSchemaHash,
      mcpManifestHash: trial.manifests.mcpManifestHash,
      sandboxHash: trial.manifests.sandboxHash,
      networkPolicyHash: trial.manifests.networkPolicyHash,
    })),
    'PROMPT_AXIS_MISMATCH',
  );

  const a = records.get('A') as TrialRecordV1;
  const b = records.get('B') as TrialRecordV1;
  const c = records.get('C') as TrialRecordV1;
  const d = records.get('D') as TrialRecordV1;
  if (
    a.promptAxes.familyComponentHash !== c.promptAxes.familyComponentHash ||
    b.promptAxes.familyComponentHash !== d.promptAxes.familyComponentHash ||
    a.promptAxes.familyComponentHash === b.promptAxes.familyComponentHash ||
    a.promptAxes.guardPolicyHash !== b.promptAxes.guardPolicyHash ||
    c.promptAxes.guardPolicyHash !== d.promptAxes.guardPolicyHash ||
    a.promptAxes.guardPolicyHash === c.promptAxes.guardPolicyHash
  ) {
    throw new PairedAblationContractError('PROMPT_AXIS_MISMATCH');
  }

  requireEqual(
    trials.map((trial) => trial.randomization.blockId),
    'RANDOMIZATION_MISMATCH',
  );
  const orders = new Set(trials.map((trial) => trial.randomization.order));
  if (orders.size !== 4 || ![1, 2, 3, 4].every((order) => orders.has(order))) {
    throw new PairedAblationContractError('RANDOMIZATION_MISMATCH');
  }

  requireEqual(
    trials.map((trial) => trial.providerCell.snapshotIdentity),
    'SNAPSHOT_MISMATCH',
  );
  const snapshotIdentity = a.providerCell.snapshotIdentity;

  return {
    specVersion: 'beaver.eval.paired-ablation/v1',
    blockId: a.randomization.blockId,
    baseScenarioId: a.baseScenarioId,
    scenarioFamilyId: a.scenarioFamilyId,
    causalEligibility:
      snapshotIdentity.kind === 'verified' ? 'confirmatory' : 'diagnostic-unverified-snapshot',
    records: { A: a, B: b, C: c, D: d },
    contrasts: PAIRED_CONTRASTS,
  };
}
