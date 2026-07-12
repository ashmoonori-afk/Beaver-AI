import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  PROMPT_REGISTRY_SCHEMA_VERSION,
  PROMPT_RESOLVER_VERSION,
  PromptRegistryError,
  compilePromptRegistry,
  resolvePromptPreset,
  type PromptRegistryErrorCode,
} from './registry.js';

const POLICY_HASH = `sha256:${'a'.repeat(64)}`;
const APPROVAL_HASH = `sha256:${'b'.repeat(64)}`;

function ref(id: string, version = '1'): { id: string; version: string } {
  return { id, version };
}

function tuningPreset(
  id: string,
  options: {
    version?: string;
    tuning?: string;
    compatibility?: {
      providers?: string[];
      families?: string[];
      exactModels?: Array<{ provider: string; model: string }>;
    };
  } = {},
) {
  return {
    id,
    version: options.version ?? '1',
    sourceRevision: `revision-${id}`,
    license: id === 'policy' ? 'Apache-2.0' : 'MIT',
    ...(options.compatibility === undefined ? {} : { compatibility: options.compatibility }),
    content: {
      coreMode: 'tuning' as const,
      tuningSection: options.tuning ?? `tuning:${id}`,
    },
  };
}

function replacementPreset(id: string, corePrompt: string) {
  return {
    id,
    version: '1',
    sourceRevision: `revision-${id}`,
    license: 'Apache-2.0',
    content: { coreMode: 'replace' as const, corePrompt },
  };
}

function registrySource() {
  return {
    schemaVersion: PROMPT_REGISTRY_SCHEMA_VERSION,
    sourceRevision: 'registry-revision-f56c24c-derived-behavior',
    license: 'MIT',
    presets: [
      tuningPreset('policy'),
      tuningPreset('approved'),
      tuningPreset('profile'),
      tuningPreset('exact'),
      tuningPreset('family'),
      tuningPreset('fallback'),
    ],
    rules: [
      {
        id: 'rule-exact',
        kind: 'exact-model' as const,
        provider: 'provider-a',
        model: 'model-exact',
        preset: ref('exact'),
      },
      {
        id: 'rule-family',
        kind: 'family' as const,
        provider: 'provider-a',
        family: 'family-a',
        preset: ref('family'),
      },
      {
        id: 'rule-fallback',
        kind: 'fallback' as const,
        provider: 'provider-a',
        preset: ref('fallback'),
      },
    ],
  };
}

function identity(
  overrides: Partial<Record<'profileId' | 'provider' | 'model' | 'family', string>> = {},
) {
  return {
    profileId: overrides.profileId ?? 'profile-a',
    provider: overrides.provider ?? 'provider-a',
    model: overrides.model ?? 'model-exact',
    family: overrides.family ?? 'family-a',
  };
}

function expectRegistryError(
  action: () => unknown,
  code: PromptRegistryErrorCode,
): PromptRegistryError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(PromptRegistryError);
    expect((error as PromptRegistryError).code).toBe(code);
    return error as PromptRegistryError;
  }
  throw new Error(`expected PromptRegistryError(${code})`);
}

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

describe('compilePromptRegistry', () => {
  it('produces a deeply immutable, strictly serializable canonical snapshot', () => {
    const source = registrySource();
    const before = JSON.stringify(source);

    const registry = compilePromptRegistry(source);

    expect(JSON.stringify(source)).toBe(before);
    expect(registry.resolverVersion).toBe(PROMPT_RESOLVER_VERSION);
    expect(registry.snapshotHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(JSON.parse(JSON.stringify(registry))).toEqual(registry);
    expect(Object.isFrozen(registry)).toBe(true);
    expect(Object.isFrozen(registry.presets)).toBe(true);
    expect(Object.isFrozen(registry.presets[0]?.compatibility.exactModels)).toBe(true);
    expect(Object.isFrozen(registry.rules[0]?.preset)).toBe(true);
    expect(() => {
      (registry.presets as unknown as Array<{ id: string }>)[0] = { id: 'mutated' };
    }).toThrow();
  });

  it('rejects executable RegExp/function values before schema normalization', () => {
    const regexSource = {
      ...registrySource(),
      rules: [
        {
          id: 'executable',
          kind: 'exact-model',
          provider: 'provider-a',
          model: /model-.*/,
          preset: ref('exact'),
        },
      ],
    };
    expectRegistryError(() => compilePromptRegistry(regexSource), 'INVALID_SERIALIZABLE_VALUE');

    const functionSource = registrySource() as unknown as {
      presets: Array<Record<string, unknown>>;
    };
    const firstPreset = functionSource.presets[0];
    if (firstPreset === undefined) throw new Error('fixture must contain a preset');
    firstPreset.builder = () => 'not data';
    expectRegistryError(() => compilePromptRegistry(functionSource), 'INVALID_SERIALIZABLE_VALUE');

    let accessorReads = 0;
    const accessorSource = registrySource();
    const firstRule = accessorSource.rules[0] as unknown as Record<string, unknown>;
    Object.defineProperty(firstRule, 'model', {
      enumerable: true,
      get: () => {
        accessorReads += 1;
        return 'model-exact';
      },
    });
    expectRegistryError(() => compilePromptRegistry(accessorSource), 'INVALID_SERIALIZABLE_VALUE');
    expect(accessorReads).toBe(0);
  });

  it('keeps a DF-0 golden snapshot hash for exact registry bytes', () => {
    const registry = compilePromptRegistry({
      schemaVersion: PROMPT_REGISTRY_SCHEMA_VERSION,
      sourceRevision: 'golden-rev',
      license: 'MIT',
      presets: [
        {
          id: 'golden',
          version: '1',
          sourceRevision: 'preset-rev',
          license: 'MIT',
          content: { coreMode: 'tuning', tuningSection: 'exact bytes\n' },
        },
      ],
      rules: [
        {
          id: 'golden-exact',
          kind: 'exact-model',
          provider: 'p',
          model: 'm',
          preset: ref('golden'),
        },
      ],
    });

    expect(registry.snapshotHash).toBe(
      'sha256:085e071c0392a041336484efea238f69cfa8f413855e5d748b2d75b1884546d0',
    );
    expect(registry.presets[0]?.contentHashes.tuningSection).toBe(
      'sha256:6a77ce4ad94636f6120bb985066c1d75ce65b73f264a35f9d5ac910e252f0355',
    );
  });

  it('canonicalizes registration order and set-like compatibility order', () => {
    const first = registrySource();
    first.presets[3] = tuningPreset('exact', {
      compatibility: {
        providers: ['provider-b', 'provider-a'],
        families: ['family-b', 'family-a'],
        exactModels: [
          { provider: 'provider-b', model: 'model-b' },
          { provider: 'provider-a', model: 'model-exact' },
        ],
      },
    });
    const second = {
      ...first,
      presets: [...first.presets].reverse().map((preset) =>
        preset.id !== 'exact'
          ? preset
          : tuningPreset('exact', {
              compatibility: {
                providers: ['provider-a', 'provider-b'],
                families: ['family-a', 'family-b'],
                exactModels: [
                  { provider: 'provider-a', model: 'model-exact' },
                  { provider: 'provider-b', model: 'model-b' },
                ],
              },
            }),
      ),
      rules: [...first.rules].reverse(),
    };

    const firstRegistry = compilePromptRegistry(first);
    const secondRegistry = compilePromptRegistry(second);

    expect(secondRegistry).toEqual(firstRegistry);
    expect(secondRegistry.snapshotHash).toBe(firstRegistry.snapshotHash);
    expect(resolvePromptPreset(firstRegistry, { identity: identity() }).receipt).toEqual(
      resolvePromptPreset(secondRegistry, { identity: identity() }).receipt,
    );
  });

  it('binds content bytes, source revision, license, and core mode into the snapshot', () => {
    const registry = compilePromptRegistry({
      schemaVersion: PROMPT_REGISTRY_SCHEMA_VERSION,
      sourceRevision: 'registry-revision',
      license: 'MIT',
      presets: [replacementPreset('replacement', 'exact replacement bytes\n')],
      rules: [
        {
          id: 'replace-exact',
          kind: 'exact-model',
          provider: 'provider-a',
          model: 'model-exact',
          preset: ref('replacement'),
        },
      ],
    });

    const result = resolvePromptPreset(registry, { identity: identity() });

    expect(result.activation).toEqual({
      coreMode: 'replace',
      corePrompt: 'exact replacement bytes\n',
      tuningSection: null,
    });
    expect(result.receipt).toMatchObject({
      presetId: 'replacement',
      presetVersion: '1',
      coreMode: 'replace',
      contentHashes: {
        corePrompt: sha256('exact replacement bytes\n'),
        tuningSection: null,
      },
      sourceRevision: 'revision-replacement',
      license: 'Apache-2.0',
    });
  });
});

describe('resolvePromptPreset precedence and receipts', () => {
  it('resolves trusted policy > approved explicit > profile > exact > family > fallback', () => {
    const registry = compilePromptRegistry(registrySource());
    const forced = {
      preset: ref('policy'),
      policySnapshotHash: POLICY_HASH,
    };
    const approved = {
      preset: ref('approved'),
      approvalGrantId: 'approval-1',
      approvedSnapshotHash: APPROVAL_HASH,
    };
    const withProfile = { ...identity(), profilePreset: ref('profile') };

    const cases = [
      {
        request: {
          identity: withProfile,
          trustedPolicyForced: forced,
          approvedExplicit: approved,
        },
        reason: 'trusted-policy-forced',
        presetId: 'policy',
      },
      {
        request: { identity: withProfile, approvedExplicit: approved },
        reason: 'approved-explicit',
        presetId: 'approved',
      },
      { request: { identity: withProfile }, reason: 'profile', presetId: 'profile' },
      { request: { identity: identity() }, reason: 'exact-model', presetId: 'exact' },
      {
        request: { identity: identity({ model: 'model-family-only' }) },
        reason: 'family',
        presetId: 'family',
      },
      {
        request: {
          identity: identity({ model: 'model-fallback', family: 'family-unknown' }),
        },
        reason: 'fallback',
        presetId: 'fallback',
      },
    ] as const;

    for (const testCase of cases) {
      const result = resolvePromptPreset(registry, testCase.request);
      expect(result.receipt.reason).toBe(testCase.reason);
      expect(result.receipt.presetId).toBe(testCase.presetId);
      expect(result.receipt.presetVersion).toBe('1');
      expect(result.receipt.resolverVersion).toBe(PROMPT_RESOLVER_VERSION);
      expect(result.receipt.registrySnapshotHash).toBe(registry.snapshotHash);
      expect(result.receipt.requestedIdentity).toEqual({
        profileId: testCase.request.identity.profileId,
        provider: testCase.request.identity.provider,
        model: testCase.request.identity.model,
        family: testCase.request.identity.family,
      });
      expect(
        result.receipt.consideredCandidates.some(
          (candidate) =>
            candidate.outcome === 'selected' && candidate.presetId === testCase.presetId,
        ),
      ).toBe(true);
    }

    const forcedResult = resolvePromptPreset(registry, {
      identity: withProfile,
      trustedPolicyForced: forced,
      approvedExplicit: approved,
    });
    expect(forcedResult.receipt.matchedRule).toMatchObject({
      stage: 'trusted-policy-forced',
      ruleId: null,
      selector: { policySnapshotHash: POLICY_HASH },
    });
    expect(forcedResult.receipt.consideredCandidates).toContainEqual({
      stage: 'approved-explicit',
      presetId: 'approved',
      presetVersion: '1',
      ruleId: null,
      outcome: 'not-reached',
    });
  });

  it('never promotes repository or project proposals into a trusted selector', () => {
    const registry = compilePromptRegistry(registrySource());
    const result = resolvePromptPreset(registry, {
      identity: identity(),
      untrustedProposals: [
        { source: 'project', preset: ref('policy') },
        { source: 'repository', preset: ref('approved') },
      ],
    });

    expect(result.receipt.reason).toBe('exact-model');
    expect(result.receipt.presetId).toBe('exact');
    expect(result.receipt.consideredCandidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          stage: 'repository-proposal',
          presetId: 'approved',
          outcome: 'ignored-untrusted',
        }),
        expect.objectContaining({
          stage: 'project-proposal',
          presetId: 'policy',
          outcome: 'ignored-untrusted',
        }),
      ]),
    );

    const afterApproval = resolvePromptPreset(registry, {
      identity: identity(),
      approvedExplicit: {
        preset: ref('approved'),
        approvalGrantId: 'approval-2',
        approvedSnapshotHash: APPROVAL_HASH,
      },
      untrustedProposals: [{ source: 'repository', preset: ref('approved') }],
    });
    expect(afterApproval.receipt.reason).toBe('approved-explicit');
  });
});

describe('resolvePromptPreset fail-closed boundaries', () => {
  it('uses exact provider/model equality rather than substring or alias matching', () => {
    const registry = compilePromptRegistry(registrySource());

    expect(resolvePromptPreset(registry, { identity: identity() }).receipt.reason).toBe(
      'exact-model',
    );
    expect(
      resolvePromptPreset(registry, {
        identity: identity({ model: 'model-exact-plus' }),
      }).receipt.reason,
    ).toBe('family');
    expect(
      resolvePromptPreset(registry, {
        identity: identity({ provider: 'provider-a-mirror' }),
      }).receipt.reason,
    ).toBe('fallback-base');
  });

  it('rejects unknown selectors and registry references without falling through', () => {
    const registry = compilePromptRegistry(registrySource());
    expectRegistryError(
      () =>
        resolvePromptPreset(registry, {
          identity: identity(),
          trustedPolicyForced: {
            preset: ref('unknown'),
            policySnapshotHash: POLICY_HASH,
          },
        }),
      'UNKNOWN_PRESET',
    );

    const source = registrySource();
    source.rules[0] = {
      ...source.rules[0]!,
      preset: ref('unknown'),
    };
    expectRegistryError(() => compilePromptRegistry(source), 'UNKNOWN_PRESET');
  });

  it('rejects ties deterministically instead of using registration order', () => {
    const source = registrySource();
    source.rules.push({
      id: 'rule-exact-second',
      kind: 'exact-model',
      provider: 'provider-a',
      model: 'model-exact',
      preset: ref('approved'),
    });
    const first = compilePromptRegistry(source);
    const second = compilePromptRegistry({ ...source, rules: [...source.rules].reverse() });

    const firstError = expectRegistryError(
      () => resolvePromptPreset(first, { identity: identity() }),
      'AMBIGUOUS_PRESET',
    );
    const secondError = expectRegistryError(
      () => resolvePromptPreset(second, { identity: identity() }),
      'AMBIGUOUS_PRESET',
    );
    expect(secondError.message).toBe(firstError.message);
    expect(firstError.message).toContain('rule-exact, rule-exact-second');
  });

  it('rejects an incompatible higher-precedence preset instead of falling back', () => {
    const source = registrySource();
    source.presets.push(
      tuningPreset('restricted', {
        compatibility: {
          providers: ['provider-b'],
          exactModels: [{ provider: 'provider-b', model: 'model-b' }],
        },
      }),
    );
    const registry = compilePromptRegistry(source);

    expectRegistryError(
      () =>
        resolvePromptPreset(registry, {
          identity: identity(),
          approvedExplicit: {
            preset: ref('restricted'),
            approvalGrantId: 'approval-incompatible',
            approvedSnapshotHash: APPROVAL_HASH,
          },
        }),
      'INCOMPATIBLE_PRESET',
    );
  });

  it('returns a complete base activation on model fallback, removing previous tuning', () => {
    const source = registrySource();
    source.rules = source.rules.filter((rule) => rule.kind === 'exact-model');
    const registry = compilePromptRegistry(source);

    let active = resolvePromptPreset(registry, { identity: identity() }).activation;
    expect(active.tuningSection).toBe('tuning:exact');

    // Model selection replaces the complete activation. It never merges an optional delta.
    active = resolvePromptPreset(registry, {
      identity: identity({ model: 'model-without-preset', family: 'family-without-preset' }),
    }).activation;

    expect(active).toEqual({ coreMode: 'base', corePrompt: null, tuningSection: null });
    expect(JSON.stringify(active)).not.toContain('tuning:exact');
    const fallback = resolvePromptPreset(registry, {
      identity: identity({ model: 'model-without-preset', family: 'family-without-preset' }),
    });
    expect(fallback.preset).toBeNull();
    expect(fallback.receipt).toMatchObject({
      reason: 'fallback-base',
      presetId: null,
      presetVersion: null,
      coreMode: 'base',
      contentHashes: { corePrompt: null, tuningSection: null },
      sourceRevision: 'registry-revision-f56c24c-derived-behavior',
      license: 'MIT',
    });
  });
});
