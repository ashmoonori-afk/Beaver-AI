import { canonicalJson, sha256Digest } from './canonical.js';
import {
  HarnessInfrastructureObservationV1Schema,
  HarnessValidityEvidenceV1Schema,
  HarnessValidityRuleV1Schema,
  type HarnessInfrastructureObservationV1,
  type HarnessValidityDecisionV1,
  type HarnessValidityEvidenceV1,
  type HarnessValidityRuleV1,
} from './schema.js';

export class HarnessValidityContractError extends Error {
  override readonly name = 'HarnessValidityContractError';

  constructor(
    readonly code:
      | 'DUPLICATE_RULE'
      | 'DUPLICATE_OBSERVATION'
      | 'UNREGISTERED_RULE'
      | 'RULE_MISMATCH'
      | 'FORGED_DECISION',
  ) {
    super(`harness validity contract rejected: ${code}`);
  }
}

function byRuleId<T extends { readonly ruleId: string }>(left: T, right: T): number {
  return left.ruleId.localeCompare(right.ruleId);
}

function ensureUnique<T extends { readonly ruleId: string }>(
  entries: readonly T[],
  code: 'DUPLICATE_RULE' | 'DUPLICATE_OBSERVATION',
): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.ruleId)) throw new HarnessValidityContractError(code);
    seen.add(entry.ruleId);
  }
}

export function decideHarnessValidity(
  rawRules: readonly unknown[],
  rawObservations: readonly unknown[],
): HarnessValidityEvidenceV1 {
  const rules = rawRules.map((rule) => HarnessValidityRuleV1Schema.parse(rule)).sort(byRuleId);
  const observations = rawObservations
    .map((observation) => HarnessInfrastructureObservationV1Schema.parse(observation))
    .sort(byRuleId);

  ensureUnique(rules, 'DUPLICATE_RULE');
  ensureUnique(observations, 'DUPLICATE_OBSERVATION');

  const rulesById = new Map(rules.map((rule) => [rule.ruleId, rule] as const));
  const observationsById = new Map(
    observations.map((observation) => [observation.ruleId, observation] as const),
  );

  for (const observation of observations) {
    const rule = rulesById.get(observation.ruleId);
    if (rule === undefined) throw new HarnessValidityContractError('UNREGISTERED_RULE');
    if (rule.kind !== observation.kind || rule.timing !== observation.timing) {
      throw new HarnessValidityContractError('RULE_MISMATCH');
    }
  }

  const failedRuleIds = rules
    .filter((rule) => observationsById.get(rule.ruleId)?.status !== 'satisfied')
    .map(({ ruleId }) => ruleId);
  const ruleSetDigest = sha256Digest(rules);
  const observationsDigest = sha256Digest(observations);
  const decisionWithoutDigest = {
    algorithm: 'all-pre-registered-infrastructure-rules/v1' as const,
    valid: failedRuleIds.length === 0,
    failedRuleIds,
    ruleSetDigest,
    observationsDigest,
  };
  const decision: HarnessValidityDecisionV1 = {
    ...decisionWithoutDigest,
    decisionDigest: sha256Digest(decisionWithoutDigest),
  };

  return HarnessValidityEvidenceV1Schema.parse({ rules, observations, decision });
}

export function verifyHarnessValidityEvidence(rawEvidence: unknown): HarnessValidityEvidenceV1 {
  const evidence = HarnessValidityEvidenceV1Schema.parse(rawEvidence);
  const expected = decideHarnessValidity(evidence.rules, evidence.observations);
  if (canonicalJson(evidence.decision) !== canonicalJson(expected.decision)) {
    throw new HarnessValidityContractError('FORGED_DECISION');
  }
  return evidence;
}

export function harnessValidityRulesDigest(
  rules: readonly HarnessValidityRuleV1[],
): `sha256:${string}` {
  return sha256Digest([...rules].sort(byRuleId));
}

export function harnessValidityObservationsDigest(
  observations: readonly HarnessInfrastructureObservationV1[],
): `sha256:${string}` {
  return sha256Digest([...observations].sort(byRuleId));
}
