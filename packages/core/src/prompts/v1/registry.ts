import { createHash } from 'node:crypto';

import {
  PROMPT_REGISTRY_SCHEMA_VERSION,
  PROMPT_RESOLVER_VERSION,
  PromptRegistrySourceSchema,
  ResolvePromptPresetRequestSchema,
  type PromptPresetRefInput,
  type PromptPresetRuleInput,
  type PromptPresetSourceInput,
  type ResolvePromptPresetRequest,
} from './schema.js';

export {
  PROMPT_REGISTRY_SCHEMA_VERSION,
  PROMPT_RESOLVER_VERSION,
  PromptPresetRefSchema,
  PromptPresetRuleSchema,
  PromptPresetSourceSchema,
  PromptRegistrySourceSchema,
  ResolvePromptPresetRequestSchema,
} from './schema.js';
export type {
  PromptPresetRefInput,
  PromptPresetRuleInput,
  PromptPresetSourceInput,
  PromptRegistrySourceInput,
  ResolvePromptPresetRequest,
} from './schema.js';

export type Sha256Id = `sha256:${string}`;
export type PromptCoreMode = 'base' | 'tuning' | 'replace';
export type PromptResolutionReason =
  | 'trusted-policy-forced'
  | 'approved-explicit'
  | 'profile'
  | 'exact-model'
  | 'family'
  | 'fallback'
  | 'fallback-base';

export type PromptRegistryErrorCode =
  | 'INVALID_SERIALIZABLE_VALUE'
  | 'INVALID_REGISTRY'
  | 'INVALID_REQUEST'
  | 'DUPLICATE_PRESET'
  | 'DUPLICATE_RULE'
  | 'DUPLICATE_SET_VALUE'
  | 'UNKNOWN_PRESET'
  | 'AMBIGUOUS_PRESET'
  | 'INCOMPATIBLE_PRESET';

export class PromptRegistryError extends Error {
  override readonly name = 'PromptRegistryError';

  constructor(
    readonly code: PromptRegistryErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface CompiledPromptPresetRef {
  readonly id: string;
  readonly version: string;
}

export interface CompiledExactModelIdentity {
  readonly provider: string;
  readonly model: string;
}

export interface CompiledPromptPreset {
  readonly id: string;
  readonly version: string;
  readonly sourceRevision: string;
  readonly license: string;
  readonly compatibility: {
    readonly providers: readonly string[];
    readonly families: readonly string[];
    readonly exactModels: readonly CompiledExactModelIdentity[];
  };
  readonly content: {
    readonly coreMode: Exclude<PromptCoreMode, 'base'>;
    readonly corePrompt: string | null;
    readonly tuningSection: string | null;
  };
  readonly contentHashes: PromptContentHashes;
}

export interface CompiledPromptPresetRule {
  readonly id: string;
  readonly kind: 'exact-model' | 'family' | 'fallback';
  readonly provider: string | null;
  readonly model: string | null;
  readonly family: string | null;
  readonly preset: CompiledPromptPresetRef;
}

export interface CompiledPromptRegistry {
  readonly schemaVersion: typeof PROMPT_REGISTRY_SCHEMA_VERSION;
  readonly resolverVersion: typeof PROMPT_RESOLVER_VERSION;
  readonly sourceRevision: string;
  readonly license: string;
  readonly presets: readonly CompiledPromptPreset[];
  readonly rules: readonly CompiledPromptPresetRule[];
  readonly snapshotHash: Sha256Id;
}

export interface PromptContentHashes {
  readonly corePrompt: Sha256Id | null;
  readonly tuningSection: Sha256Id | null;
}

export interface ResolvedPromptActivation {
  /** Consumers replace this complete value on every model selection; it is not a merge patch. */
  readonly coreMode: PromptCoreMode;
  readonly corePrompt: string | null;
  readonly tuningSection: string | null;
}

export type PromptCandidateStage =
  | PromptResolutionReason
  | 'repository-proposal'
  | 'project-proposal';
export type PromptCandidateOutcome = 'selected' | 'not-reached' | 'ignored-untrusted';

export interface PromptCandidateReceipt {
  readonly stage: PromptCandidateStage;
  readonly presetId: string | null;
  readonly presetVersion: string | null;
  readonly ruleId: string | null;
  readonly outcome: PromptCandidateOutcome;
}

export interface PromptMatchedRuleReceipt {
  readonly stage: PromptResolutionReason;
  readonly ruleId: string | null;
  readonly selector: {
    readonly policySnapshotHash: Sha256Id | null;
    readonly approvalGrantId: string | null;
    readonly approvedSnapshotHash: Sha256Id | null;
    readonly profileId: string | null;
    readonly provider: string | null;
    readonly model: string | null;
    readonly family: string | null;
  };
}

export interface PromptResolutionReceipt {
  readonly resolverVersion: typeof PROMPT_RESOLVER_VERSION;
  readonly registrySnapshotHash: Sha256Id;
  readonly presetId: string | null;
  readonly presetVersion: string | null;
  readonly reason: PromptResolutionReason;
  readonly matchedRule: PromptMatchedRuleReceipt;
  readonly consideredCandidates: readonly PromptCandidateReceipt[];
  readonly requestedIdentity: {
    readonly profileId: string;
    readonly provider: string;
    readonly model: string;
    readonly family: string;
  };
  readonly coreMode: PromptCoreMode;
  readonly contentHashes: PromptContentHashes;
  readonly sourceRevision: string;
  readonly license: string;
}

export interface ResolvedPromptPreset {
  readonly activation: ResolvedPromptActivation;
  readonly preset: CompiledPromptPreset | null;
  readonly receipt: PromptResolutionReceipt;
}

interface InternalCandidate {
  readonly stage: PromptCandidateStage;
  readonly ref: CompiledPromptPresetRef | null;
  readonly rule: CompiledPromptPresetRule | null;
  readonly outcomeWhenUnselected: Exclude<PromptCandidateOutcome, 'selected'>;
}

/**
 * Compile a data-only registry into a canonical immutable snapshot.
 *
 * This boundary intentionally accepts no RegExp, callback, clock, environment,
 * filesystem, database, or provider handle. Exact and family matching remain
 * reviewable serialized facts.
 */
export function compilePromptRegistry(source: unknown): CompiledPromptRegistry {
  assertStrictSerializable(source, '$', new Set<object>());
  const parsed = PromptRegistrySourceSchema.safeParse(source);
  if (!parsed.success) {
    throw new PromptRegistryError('INVALID_REGISTRY', formatValidationIssues(parsed.error.issues));
  }

  const duplicatePreset = firstDuplicate(parsed.data.presets.map((preset) => presetKey(preset)));
  if (duplicatePreset !== undefined) {
    throw new PromptRegistryError(
      'DUPLICATE_PRESET',
      `duplicate prompt preset '${duplicatePreset}'`,
    );
  }
  const duplicateRule = firstDuplicate(parsed.data.rules.map((rule) => rule.id));
  if (duplicateRule !== undefined) {
    throw new PromptRegistryError('DUPLICATE_RULE', `duplicate prompt rule '${duplicateRule}'`);
  }

  const presets = parsed.data.presets.map(normalizePreset).sort(comparePresets);
  const rules = parsed.data.rules.map(normalizeRule).sort(compareRules);
  const knownPresets = new Set(presets.map((preset) => presetKey(preset)));
  const unknownRule = rules.find((rule) => !knownPresets.has(presetKey(rule.preset)));
  if (unknownRule !== undefined) {
    throw new PromptRegistryError(
      'UNKNOWN_PRESET',
      `prompt rule '${unknownRule.id}' references unknown preset '${presetKey(unknownRule.preset)}'`,
    );
  }

  const snapshotBody = {
    schemaVersion: PROMPT_REGISTRY_SCHEMA_VERSION,
    resolverVersion: PROMPT_RESOLVER_VERSION,
    sourceRevision: parsed.data.sourceRevision,
    license: parsed.data.license,
    presets,
    rules,
  };
  const registry: CompiledPromptRegistry = {
    ...snapshotBody,
    snapshotHash: sha256(canonicalJson(snapshotBody)),
  };
  return deepFreeze(registry);
}

/** Resolve one complete prompt activation. The return value is never a state delta. */
export function resolvePromptPreset(
  registry: CompiledPromptRegistry,
  requestSource: unknown,
): ResolvedPromptPreset {
  assertStrictSerializable(requestSource, '$', new Set<object>());
  const parsed = ResolvePromptPresetRequestSchema.safeParse(requestSource);
  if (!parsed.success) {
    throw new PromptRegistryError('INVALID_REQUEST', formatValidationIssues(parsed.error.issues));
  }
  const request = parsed.data;

  const exactRules = registry.rules.filter(
    (rule) =>
      rule.kind === 'exact-model' &&
      rule.provider === request.identity.provider &&
      rule.model === request.identity.model,
  );
  const familyRules = registry.rules.filter(
    (rule) =>
      rule.kind === 'family' &&
      (rule.provider === null || rule.provider === request.identity.provider) &&
      rule.family === request.identity.family,
  );
  const fallbackRules = registry.rules.filter(
    (rule) =>
      rule.kind === 'fallback' &&
      (rule.provider === null || rule.provider === request.identity.provider),
  );

  const candidates: InternalCandidate[] = [];
  if (request.trustedPolicyForced !== undefined) {
    candidates.push(directCandidate('trusted-policy-forced', request.trustedPolicyForced.preset));
  }
  if (request.approvedExplicit !== undefined) {
    candidates.push(directCandidate('approved-explicit', request.approvedExplicit.preset));
  }
  if (request.identity.profilePreset !== undefined) {
    candidates.push(directCandidate('profile', request.identity.profilePreset));
  }
  candidates.push(...exactRules.map(ruleCandidate));
  candidates.push(...familyRules.map(ruleCandidate));
  if (fallbackRules.length > 0) {
    candidates.push(...fallbackRules.map(ruleCandidate));
  } else {
    candidates.push({
      stage: 'fallback-base',
      ref: null,
      rule: null,
      outcomeWhenUnselected: 'not-reached',
    });
  }
  candidates.push(...proposalCandidates(request));

  const selection = selectCandidate(registry, request, exactRules, familyRules, fallbackRules);
  const selectedPreset =
    selection.ref === null ? null : requireCompatiblePreset(registry, selection.ref, request);
  const activation = activationFor(selectedPreset);
  const contentHashes = selectedPreset?.contentHashes ?? {
    corePrompt: null,
    tuningSection: null,
  };
  const selectedCandidateIndex = candidates.findIndex((candidate) =>
    candidatesEqual(candidate, selection),
  );
  if (selectedCandidateIndex < 0) {
    throw new PromptRegistryError(
      'INVALID_REQUEST',
      'internal prompt selection candidate mismatch',
    );
  }

  const receipt: PromptResolutionReceipt = {
    resolverVersion: PROMPT_RESOLVER_VERSION,
    registrySnapshotHash: registry.snapshotHash,
    presetId: selectedPreset?.id ?? null,
    presetVersion: selectedPreset?.version ?? null,
    reason: selection.stage as PromptResolutionReason,
    matchedRule: matchedRuleFor(selection, request),
    consideredCandidates: candidates.map((candidate, index) => ({
      stage: candidate.stage,
      presetId: candidate.ref?.id ?? null,
      presetVersion: candidate.ref?.version ?? null,
      ruleId: candidate.rule?.id ?? null,
      outcome: index === selectedCandidateIndex ? 'selected' : candidate.outcomeWhenUnselected,
    })),
    requestedIdentity: {
      profileId: request.identity.profileId,
      provider: request.identity.provider,
      model: request.identity.model,
      family: request.identity.family,
    },
    coreMode: activation.coreMode,
    contentHashes,
    sourceRevision: selectedPreset?.sourceRevision ?? registry.sourceRevision,
    license: selectedPreset?.license ?? registry.license,
  };

  return deepFreeze({ activation, preset: selectedPreset, receipt });
}

function normalizePreset(preset: PromptPresetSourceInput): CompiledPromptPreset {
  const providers = normalizeStringSet(
    preset.compatibility?.providers ?? [],
    `preset '${presetKey(preset)}' compatibility.providers`,
  );
  const families = normalizeStringSet(
    preset.compatibility?.families ?? [],
    `preset '${presetKey(preset)}' compatibility.families`,
  );
  const exactModels = [...(preset.compatibility?.exactModels ?? [])]
    .map((identity) => ({ provider: identity.provider, model: identity.model }))
    .sort(compareExactModels);
  const duplicateExactModel = firstDuplicate(
    exactModels.map((identity) => `${identity.provider}\u0000${identity.model}`),
  );
  if (duplicateExactModel !== undefined) {
    throw new PromptRegistryError(
      'DUPLICATE_SET_VALUE',
      `preset '${presetKey(preset)}' has duplicate exact model compatibility`,
    );
  }

  const content =
    preset.content.coreMode === 'tuning'
      ? {
          coreMode: 'tuning' as const,
          corePrompt: null,
          tuningSection: preset.content.tuningSection,
        }
      : {
          coreMode: 'replace' as const,
          corePrompt: preset.content.corePrompt,
          tuningSection: null,
        };

  return {
    id: preset.id,
    version: preset.version,
    sourceRevision: preset.sourceRevision,
    license: preset.license,
    compatibility: { providers, families, exactModels },
    content,
    contentHashes: {
      corePrompt: content.corePrompt === null ? null : sha256(content.corePrompt),
      tuningSection: content.tuningSection === null ? null : sha256(content.tuningSection),
    },
  };
}

function normalizeRule(rule: PromptPresetRuleInput): CompiledPromptPresetRule {
  switch (rule.kind) {
    case 'exact-model':
      return {
        id: rule.id,
        kind: rule.kind,
        provider: rule.provider,
        model: rule.model,
        family: null,
        preset: { ...rule.preset },
      };
    case 'family':
      return {
        id: rule.id,
        kind: rule.kind,
        provider: rule.provider ?? null,
        model: null,
        family: rule.family,
        preset: { ...rule.preset },
      };
    case 'fallback':
      return {
        id: rule.id,
        kind: rule.kind,
        provider: rule.provider ?? null,
        model: null,
        family: null,
        preset: { ...rule.preset },
      };
  }
}

function selectCandidate(
  registry: CompiledPromptRegistry,
  request: ResolvePromptPresetRequest,
  exactRules: readonly CompiledPromptPresetRule[],
  familyRules: readonly CompiledPromptPresetRule[],
  fallbackRules: readonly CompiledPromptPresetRule[],
): InternalCandidate {
  if (request.trustedPolicyForced !== undefined) {
    const candidate = directCandidate('trusted-policy-forced', request.trustedPolicyForced.preset);
    requireCompatiblePreset(registry, candidate.ref as CompiledPromptPresetRef, request);
    return candidate;
  }
  if (request.approvedExplicit !== undefined) {
    const candidate = directCandidate('approved-explicit', request.approvedExplicit.preset);
    requireCompatiblePreset(registry, candidate.ref as CompiledPromptPresetRef, request);
    return candidate;
  }
  if (request.identity.profilePreset !== undefined) {
    const candidate = directCandidate('profile', request.identity.profilePreset);
    requireCompatiblePreset(registry, candidate.ref as CompiledPromptPresetRef, request);
    return candidate;
  }
  if (exactRules.length > 0) return selectSingleRule(registry, request, 'exact-model', exactRules);
  if (familyRules.length > 0) return selectSingleRule(registry, request, 'family', familyRules);
  if (fallbackRules.length > 0)
    return selectSingleRule(registry, request, 'fallback', fallbackRules);
  return {
    stage: 'fallback-base',
    ref: null,
    rule: null,
    outcomeWhenUnselected: 'not-reached',
  };
}

function selectSingleRule(
  registry: CompiledPromptRegistry,
  request: ResolvePromptPresetRequest,
  stage: 'exact-model' | 'family' | 'fallback',
  rules: readonly CompiledPromptPresetRule[],
): InternalCandidate {
  if (rules.length !== 1) {
    const ruleIds = rules.map((rule) => rule.id).sort(compareStrings);
    throw new PromptRegistryError(
      'AMBIGUOUS_PRESET',
      `ambiguous ${stage} prompt rules for '${request.identity.provider}/${request.identity.model}': ${ruleIds.join(', ')}`,
    );
  }
  const candidate = ruleCandidate(rules[0] as CompiledPromptPresetRule);
  requireCompatiblePreset(registry, candidate.ref as CompiledPromptPresetRef, request);
  return candidate;
}

function requireCompatiblePreset(
  registry: CompiledPromptRegistry,
  ref: CompiledPromptPresetRef,
  request: ResolvePromptPresetRequest,
): CompiledPromptPreset {
  const preset = registry.presets.find(
    (candidate) => candidate.id === ref.id && candidate.version === ref.version,
  );
  if (preset === undefined) {
    throw new PromptRegistryError('UNKNOWN_PRESET', `unknown prompt preset '${presetKey(ref)}'`);
  }
  if (!isCompatible(preset, request.identity)) {
    throw new PromptRegistryError(
      'INCOMPATIBLE_PRESET',
      `prompt preset '${presetKey(ref)}' is incompatible with '${request.identity.provider}/${request.identity.model}'`,
    );
  }
  return preset;
}

function isCompatible(
  preset: CompiledPromptPreset,
  identity: ResolvePromptPresetRequest['identity'],
): boolean {
  const { compatibility } = preset;
  if (compatibility.providers.length > 0 && !compatibility.providers.includes(identity.provider)) {
    return false;
  }
  if (compatibility.families.length > 0 && !compatibility.families.includes(identity.family)) {
    return false;
  }
  if (
    compatibility.exactModels.length > 0 &&
    !compatibility.exactModels.some(
      (candidate) => candidate.provider === identity.provider && candidate.model === identity.model,
    )
  ) {
    return false;
  }
  return true;
}

function activationFor(preset: CompiledPromptPreset | null): ResolvedPromptActivation {
  if (preset === null) {
    return { coreMode: 'base', corePrompt: null, tuningSection: null };
  }
  return {
    coreMode: preset.content.coreMode,
    corePrompt: preset.content.corePrompt,
    tuningSection: preset.content.tuningSection,
  };
}

function matchedRuleFor(
  selection: InternalCandidate,
  request: ResolvePromptPresetRequest,
): PromptMatchedRuleReceipt {
  const selector = {
    policySnapshotHash:
      selection.stage === 'trusted-policy-forced'
        ? ((request.trustedPolicyForced?.policySnapshotHash as Sha256Id | undefined) ?? null)
        : null,
    approvalGrantId:
      selection.stage === 'approved-explicit'
        ? (request.approvedExplicit?.approvalGrantId ?? null)
        : null,
    approvedSnapshotHash:
      selection.stage === 'approved-explicit'
        ? ((request.approvedExplicit?.approvedSnapshotHash as Sha256Id | undefined) ?? null)
        : null,
    profileId: selection.stage === 'profile' ? request.identity.profileId : null,
    provider:
      selection.stage === 'exact-model' ||
      selection.stage === 'family' ||
      selection.stage === 'fallback'
        ? (selection.rule?.provider ?? null)
        : null,
    model: selection.stage === 'exact-model' ? (selection.rule?.model ?? null) : null,
    family: selection.stage === 'family' ? (selection.rule?.family ?? null) : null,
  };
  return {
    stage: selection.stage as PromptResolutionReason,
    ruleId: selection.rule?.id ?? null,
    selector,
  };
}

function directCandidate(
  stage: 'trusted-policy-forced' | 'approved-explicit' | 'profile',
  ref: PromptPresetRefInput,
): InternalCandidate {
  return {
    stage,
    ref: { id: ref.id, version: ref.version },
    rule: null,
    outcomeWhenUnselected: 'not-reached',
  };
}

function ruleCandidate(rule: CompiledPromptPresetRule): InternalCandidate {
  return {
    stage: rule.kind,
    ref: rule.preset,
    rule,
    outcomeWhenUnselected: 'not-reached',
  };
}

function proposalCandidates(request: ResolvePromptPresetRequest): InternalCandidate[] {
  const proposals = [...(request.untrustedProposals ?? [])].sort((left, right) => {
    const bySource = compareStrings(left.source, right.source);
    return bySource !== 0
      ? bySource
      : compareStrings(presetKey(left.preset), presetKey(right.preset));
  });
  const duplicateProposal = firstDuplicate(
    proposals.map((proposal) => `${proposal.source}\u0000${presetKey(proposal.preset)}`),
  );
  if (duplicateProposal !== undefined) {
    throw new PromptRegistryError('INVALID_REQUEST', 'duplicate untrusted prompt proposal');
  }
  return proposals.map((proposal) => ({
    stage: proposal.source === 'repository' ? 'repository-proposal' : 'project-proposal',
    ref: { ...proposal.preset },
    rule: null,
    outcomeWhenUnselected: 'ignored-untrusted',
  }));
}

function candidatesEqual(left: InternalCandidate, right: InternalCandidate): boolean {
  return (
    left.stage === right.stage &&
    left.rule?.id === right.rule?.id &&
    left.ref?.id === right.ref?.id &&
    left.ref?.version === right.ref?.version
  );
}

function normalizeStringSet(values: readonly string[], context: string): readonly string[] {
  const duplicate = firstDuplicate(values);
  if (duplicate !== undefined) {
    throw new PromptRegistryError(
      'DUPLICATE_SET_VALUE',
      `${context} contains duplicate value '${duplicate}'`,
    );
  }
  return [...values].sort(compareStrings);
}

function firstDuplicate(values: readonly string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([value]) => value)
    .sort(compareStrings)[0];
}

function presetKey(ref: Pick<CompiledPromptPresetRef, 'id' | 'version'>): string {
  return `${ref.id}@${ref.version}`;
}

function comparePresets(left: CompiledPromptPreset, right: CompiledPromptPreset): number {
  return compareStrings(presetKey(left), presetKey(right));
}

function compareRules(left: CompiledPromptPresetRule, right: CompiledPromptPresetRule): number {
  return compareStrings(left.id, right.id);
}

function compareExactModels(
  left: CompiledExactModelIdentity,
  right: CompiledExactModelIdentity,
): number {
  return compareStrings(
    `${left.provider}\u0000${left.model}`,
    `${right.provider}\u0000${right.model}`,
  );
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sha256(value: string): Sha256Id {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') return Object.is(value, -0) ? '0' : JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort(compareStrings)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function deepFreeze<T>(value: T): T {
  freeze(value, new WeakSet<object>());
  return value;
}

function freeze(value: unknown, seen: WeakSet<object>): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) return;
  seen.add(value);
  for (const child of Object.values(value)) freeze(child, seen);
  Object.freeze(value);
}

function assertStrictSerializable(value: unknown, path: string, ancestors: Set<object>): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return;
    throw new PromptRegistryError('INVALID_SERIALIZABLE_VALUE', `${path} is not a finite number`);
  }
  if (typeof value !== 'object') {
    throw new PromptRegistryError(
      'INVALID_SERIALIZABLE_VALUE',
      `${path} has non-serializable type '${typeof value}'`,
    );
  }
  if (ancestors.has(value)) {
    throw new PromptRegistryError('INVALID_SERIALIZABLE_VALUE', `${path} is cyclic`);
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (descriptor === undefined) {
          throw new PromptRegistryError('INVALID_SERIALIZABLE_VALUE', `${path} is a sparse array`);
        }
        if (!('value' in descriptor)) {
          throw new PromptRegistryError(
            'INVALID_SERIALIZABLE_VALUE',
            `${path}[${index}] cannot be an accessor`,
          );
        }
        assertStrictSerializable(descriptor.value, `${path}[${index}]`, ancestors);
      }
      const unexpectedArrayKey = Reflect.ownKeys(value).find((key) => {
        if (key === 'length') return false;
        if (typeof key !== 'string') return true;
        const index = Number(key);
        return (
          !Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== key
        );
      });
      if (unexpectedArrayKey !== undefined) {
        throw new PromptRegistryError(
          'INVALID_SERIALIZABLE_VALUE',
          `${path} has a non-JSON array property`,
        );
      }
      return;
    }
    const prototype = Object.getPrototypeOf(value) as unknown;
    if (prototype !== Object.prototype && prototype !== null) {
      throw new PromptRegistryError(
        'INVALID_SERIALIZABLE_VALUE',
        `${path} must have a plain or null prototype`,
      );
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') {
        throw new PromptRegistryError(
          'INVALID_SERIALIZABLE_VALUE',
          `${path} has a symbol property`,
        );
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) {
        throw new PromptRegistryError(
          'INVALID_SERIALIZABLE_VALUE',
          `${path}.${key} must be an enumerable data property`,
        );
      }
      assertStrictSerializable(descriptor.value, `${path}.${key}`, ancestors);
    }
  } finally {
    ancestors.delete(value);
  }
}

function formatValidationIssues(
  issues: readonly { path: PropertyKey[]; message: string }[],
): string {
  return issues
    .map((issue) => `${issue.path.length === 0 ? '$' : issue.path.join('.')}: ${issue.message}`)
    .sort(compareStrings)
    .join('; ');
}
