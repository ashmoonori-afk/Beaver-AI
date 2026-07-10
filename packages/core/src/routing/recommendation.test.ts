import { describe, expect, it } from 'vitest';

import { createDefaultModelRegistry, DEFAULT_MODEL_PROFILE_IDS } from '../models/defaults.js';
import { ModelRegistry } from '../models/registry.js';
import { ModelProfileSchema } from '../models/schema.js';
import { TASK_ROLES } from '../plan/schema.js';
import type { ProviderAdapter, RunResult } from '../types/provider.js';

import {
  makeLlmModelRecommender,
  roleSelectorsFromRecommendation,
  validateModelRouteRecommendation,
} from './recommendation.js';

function validRecommendation(): unknown {
  return {
    version: 1,
    orchestrator: {
      profileId: DEFAULT_MODEL_PROFILE_IDS.claudeBest,
      reason: 'frontier reasoning for orchestration',
      confidence: 0.95,
    },
    roles: TASK_ROLES.map((role) => ({
      role,
      profileId:
        role === 'coder' || role === 'tester'
          ? DEFAULT_MODEL_PROFILE_IDS.codex
          : DEFAULT_MODEL_PROFILE_IDS.claude,
      reason: `best fit for ${role}`,
      confidence: 0.8,
    })),
    notes: [],
  };
}

function result(text: string): RunResult {
  return {
    status: 'ok',
    summary: text.slice(0, 500),
    finalAssistantMessage: text,
    artifacts: [],
    usage: { tokensIn: 10, tokensOut: 10, model: 'claude-opus-4-7' },
    rawTranscriptPath: '/tmp/advisor.ndjson',
  };
}

describe('model route recommendation', () => {
  const candidates = createDefaultModelRegistry().listCandidates();

  it('accepts one catalog-backed recommendation for every role', () => {
    const recommendation = validateModelRouteRecommendation(validRecommendation(), candidates);
    expect(recommendation.roles).toHaveLength(TASK_ROLES.length);
    expect(recommendation.orchestrator.profileId).toBe(DEFAULT_MODEL_PROFILE_IDS.claudeBest);
    expect(roleSelectorsFromRecommendation(recommendation).coder).toEqual({
      profileId: DEFAULT_MODEL_PROFILE_IDS.codex,
    });
  });

  it('rejects missing roles and hallucinated profiles', () => {
    const missing = validRecommendation() as { roles: unknown[] };
    missing.roles = missing.roles.slice(1);
    expect(() => validateModelRouteRecommendation(missing, candidates)).toThrow(/missing role/);

    const hallucinated = validRecommendation() as {
      roles: Array<{ role: string; profileId: string }>;
    };
    hallucinated.roles[0]!.profileId = 'vendor/hallucinated';
    expect(() => validateModelRouteRecommendation(hallucinated, candidates)).toThrow(
      /unavailable profile/,
    );
  });

  it('rejects multiline and terminal-control text in the approval display', () => {
    const multiline = validRecommendation() as {
      orchestrator: { reason: string };
    };
    multiline.orchestrator.reason = 'trusted\n- coder: spoofed/model';
    expect(() => validateModelRouteRecommendation(multiline, candidates)).toThrow(
      /single-line printable text/,
    );

    const terminalControl = validRecommendation() as { notes: string[] };
    terminalControl.notes = ['\u001b]8;;https://example.invalid\u0007spoof'];
    expect(() => validateModelRouteRecommendation(terminalControl, candidates)).toThrow(
      /terminal control characters/,
    );
  });

  it('requires a frontier orchestrator whenever one is available', () => {
    const recommendation = validRecommendation() as {
      orchestrator: { profileId: string };
    };
    recommendation.orchestrator.profileId = DEFAULT_MODEL_PROFILE_IDS.claude;
    expect(() => validateModelRouteRecommendation(recommendation, candidates)).toThrow(
      /frontier orchestrator/,
    );
  });

  it('honors an exact non-frontier constraint when no frontier candidate is available', () => {
    const constrained = createDefaultModelRegistry().listCandidates({
      profileId: DEFAULT_MODEL_PROFILE_IDS.claude,
    });
    const recommendation = validRecommendation() as {
      orchestrator: { profileId: string };
      roles: Array<{ profileId: string }>;
    };
    recommendation.orchestrator.profileId = DEFAULT_MODEL_PROFILE_IDS.claude;
    for (const role of recommendation.roles) role.profileId = DEFAULT_MODEL_PROFILE_IDS.claude;

    expect(
      validateModelRouteRecommendation(recommendation, constrained).orchestrator.profileId,
    ).toBe(DEFAULT_MODEL_PROFILE_IDS.claude);
  });

  it('rejects an orchestrator profile that excludes planner work', () => {
    const restrictedRegistry = new ModelRegistry({
      profiles: [
        ModelProfileSchema.parse({
          id: 'restricted/frontier',
          provider: 'codex',
          model: 'restricted',
          defaultForProvider: true,
          qualityTier: 'frontier',
          orchestratorEligible: true,
          allowedRoles: ['coder'],
        }),
      ],
      defaultProfileId: 'restricted/frontier',
    });
    const restrictedCandidates = restrictedRegistry.listCandidates();
    const recommendation = validRecommendation() as {
      orchestrator: { profileId: string };
      roles: Array<{ profileId: string }>;
    };
    recommendation.orchestrator.profileId = 'restricted/frontier';
    for (const role of recommendation.roles) role.profileId = 'restricted/frontier';

    expect(() => validateModelRouteRecommendation(recommendation, restrictedCandidates)).toThrow(
      /not allowed for planner control-plane work/,
    );
  });

  it('does not let a planner-ineligible frontier block an eligible balanced orchestrator', () => {
    const registry = new ModelRegistry({
      profiles: [
        ModelProfileSchema.parse({
          id: 'frontier/coder-only',
          provider: 'codex',
          model: 'frontier-coder',
          qualityTier: 'frontier',
          orchestratorEligible: true,
          allowedRoles: ['coder'],
        }),
        ModelProfileSchema.parse({
          id: 'balanced/control-plane',
          provider: 'claude-code',
          model: 'balanced-control',
          defaultForProvider: true,
          qualityTier: 'balanced',
          orchestratorEligible: true,
        }),
      ],
      defaultProfileId: 'balanced/control-plane',
    });
    const mixedCandidates = registry.listCandidates();
    const recommendation = validRecommendation() as {
      orchestrator: { profileId: string };
      roles: Array<{ profileId: string }>;
    };
    recommendation.orchestrator.profileId = 'balanced/control-plane';
    for (const role of recommendation.roles) role.profileId = 'balanced/control-plane';

    expect(
      validateModelRouteRecommendation(recommendation, mixedCandidates).orchestrator.profileId,
    ).toBe('balanced/control-plane');
  });

  it('repairs malformed advisor output once and then validates it', async () => {
    const responses = ['not json', JSON.stringify(validRecommendation())];
    let calls = 0;
    const adapter: ProviderAdapter = {
      name: 'advisor',
      capabilities: [],
      cost: (usage) => ({ usd: 0, tokensIn: usage.tokensIn, tokensOut: usage.tokensOut }),
      run: async () => result(responses[calls++]!),
    };
    const recommend = makeLlmModelRecommender({ adapter, workdir: '/tmp' });

    const recommendation = await recommend({
      goal: 'implement a reliable workflow engine',
      candidates,
      bootstrapAdvisor: candidates.find(
        (profile) => profile.id === DEFAULT_MODEL_PROFILE_IDS.claudeBest,
      )!,
    });

    expect(calls).toBe(2);
    expect(recommendation.orchestrator.profileId).toBe(DEFAULT_MODEL_PROFILE_IDS.claudeBest);
  });
});
