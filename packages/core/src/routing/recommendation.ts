import { z } from 'zod';

import type { ModelRouteSelector, ResolvedModelProfile } from '../models/schema.js';
import { TASK_ROLES, TaskRoleSchema, type Plan, type TaskRole } from '../plan/schema.js';
import { extractJsonObject } from '../refinement/parse.js';
import type { ProviderAdapter } from '../types/provider.js';

const DisplayTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(400)
  .refine(
    (value) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value),
    'must be single-line printable text without terminal control characters',
  );

const RecommendationEntrySchema = z.strictObject({
  profileId: z.string().trim().min(1),
  reason: DisplayTextSchema,
  confidence: z.number().min(0).max(1),
});

const RoleRecommendationSchema = RecommendationEntrySchema.extend({
  role: TaskRoleSchema,
});

const RawRecommendationSchema = z
  .strictObject({
    version: z.literal(1),
    orchestrator: RecommendationEntrySchema,
    roles: z.array(RoleRecommendationSchema),
    notes: z.array(DisplayTextSchema).default([]),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<TaskRole>();
    for (const [index, entry] of value.roles.entries()) {
      if (seen.has(entry.role)) {
        ctx.addIssue({
          code: 'custom',
          path: ['roles', index, 'role'],
          message: `duplicate role '${entry.role}'`,
        });
      }
      seen.add(entry.role);
    }
    for (const role of TASK_ROLES) {
      if (!seen.has(role)) {
        ctx.addIssue({ code: 'custom', path: ['roles'], message: `missing role '${role}'` });
      }
    }
  });

export interface ModelRecommendationEntry {
  readonly profileId: string;
  readonly reason: string;
  readonly confidence: number;
}

export interface RoleModelRecommendation extends ModelRecommendationEntry {
  readonly role: TaskRole;
}

export interface ModelRouteRecommendation {
  readonly version: 1;
  readonly orchestrator: ModelRecommendationEntry;
  readonly roles: readonly RoleModelRecommendation[];
  readonly notes: readonly string[];
}

export interface ModelRecommendationInput {
  goal: string;
  /** Available for caller-supplied plans; LLM planning happens after approval. */
  plan?: Plan;
  candidates: readonly ResolvedModelProfile[];
  bootstrapAdvisor: ResolvedModelProfile;
  feedback?: string;
}

export type ModelRecommender = (
  input: ModelRecommendationInput,
) => Promise<ModelRouteRecommendation>;

export interface MakeLlmModelRecommenderOptions {
  adapter: ProviderAdapter;
  workdir: string;
  timeoutMs?: number;
}

const SYSTEM_PROMPT = `You are Beaver's model-routing advisor.
Choose only profileId values from the supplied catalog. Optimize first for
correctness, task fit, reliability, and required capabilities. Prefer a
frontier profile for the orchestrator when one is eligible. Cost is audit
information, not a spending cap. Return one JSON object and no prose.`;

const MAX_PARSE_ATTEMPTS = 2;

export function validateModelRouteRecommendation(
  raw: unknown,
  candidates: readonly ResolvedModelProfile[],
): ModelRouteRecommendation {
  const parsed = RawRecommendationSchema.parse(raw);
  const byId = new Map(candidates.map((profile) => [profile.id, profile]));
  const canRunControlPlane = (profile: ResolvedModelProfile): boolean =>
    profile.enabled &&
    profile.orchestratorEligible &&
    (profile.allowedRoles === undefined || profile.allowedRoles.includes('planner'));

  const orchestratorProfile = byId.get(parsed.orchestrator.profileId);
  if (!orchestratorProfile) {
    throw new Error(
      `model recommendation selected unavailable orchestrator profile '${parsed.orchestrator.profileId}'`,
    );
  }
  if (!orchestratorProfile.enabled || !orchestratorProfile.orchestratorEligible) {
    throw new Error(
      `model recommendation selected ineligible orchestrator profile '${orchestratorProfile.id}'`,
    );
  }
  if (
    orchestratorProfile.allowedRoles !== undefined &&
    !orchestratorProfile.allowedRoles.includes('planner')
  ) {
    throw new Error(
      `model recommendation selected orchestrator profile '${orchestratorProfile.id}' that is not allowed for planner control-plane work`,
    );
  }
  const frontierAvailable = candidates.some(
    (profile) => canRunControlPlane(profile) && profile.qualityTier === 'frontier',
  );
  if (frontierAvailable && orchestratorProfile.qualityTier !== 'frontier') {
    throw new Error('model recommendation must use a frontier orchestrator when one is available');
  }

  for (const entry of parsed.roles) {
    const profile = byId.get(entry.profileId);
    if (!profile) {
      throw new Error(
        `model recommendation selected unavailable profile '${entry.profileId}' for role '${entry.role}'`,
      );
    }
    if (!profile.enabled) {
      throw new Error(`model recommendation selected disabled profile '${profile.id}'`);
    }
    if (profile.allowedRoles !== undefined && !profile.allowedRoles.includes(entry.role)) {
      throw new Error(`model profile '${profile.id}' is not allowed for role '${entry.role}'`);
    }
  }

  return Object.freeze({
    version: 1 as const,
    orchestrator: Object.freeze({ ...parsed.orchestrator }),
    roles: Object.freeze(parsed.roles.map((entry) => Object.freeze({ ...entry }))),
    notes: Object.freeze([...parsed.notes]),
  });
}

export function makeLlmModelRecommender(options: MakeLlmModelRecommenderOptions): ModelRecommender {
  return async (input) => {
    let repair: string | undefined;
    for (let attempt = 1; attempt <= MAX_PARSE_ATTEMPTS; attempt += 1) {
      const prompt = buildRecommendationPrompt(input, repair);
      const result = await options.adapter.run({
        prompt,
        systemPrompt: SYSTEM_PROMPT,
        workdir: options.workdir,
        timeoutMs: options.timeoutMs ?? 90_000,
        readOnly: true,
      });
      if (result.status !== 'ok') {
        throw new Error(`model advisor returned status '${result.status}': ${result.summary}`);
      }
      const rawText = result.finalAssistantMessage ?? result.summary;
      try {
        const json = extractJsonObject(rawText);
        if (!json) throw new Error('advisor output contained no JSON object');
        return validateModelRouteRecommendation(JSON.parse(json), input.candidates);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (attempt === MAX_PARSE_ATTEMPTS) {
          throw new Error(`model recommendation invalid after repair: ${message}`, {
            cause: error,
          });
        }
        repair = message;
      }
    }
    throw new Error('model recommendation failed unexpectedly');
  };
}

export function roleSelectorsFromRecommendation(
  recommendation: ModelRouteRecommendation,
): Readonly<Record<TaskRole, ModelRouteSelector>> {
  const selectors = {} as Record<TaskRole, ModelRouteSelector>;
  for (const entry of recommendation.roles) {
    selectors[entry.role] = Object.freeze({ profileId: entry.profileId });
  }
  return Object.freeze(selectors);
}

export function renderModelRouteRecommendation(
  recommendation: ModelRouteRecommendation,
  candidates: readonly ResolvedModelProfile[],
): string {
  const byId = new Map(candidates.map((profile) => [profile.id, profile]));
  const orchestrator = byId.get(recommendation.orchestrator.profileId);
  const lines = [
    'LLM model-route recommendation',
    '',
    `orchestrator: ${renderEntry(recommendation.orchestrator, orchestrator)}`,
    '',
    'role routes:',
  ];
  for (const role of TASK_ROLES) {
    const entry = recommendation.roles.find((candidate) => candidate.role === role)!;
    lines.push(`- ${role}: ${renderEntry(entry, byId.get(entry.profileId))}`);
  }
  if (recommendation.notes.length > 0) {
    lines.push('', 'advisor notes:');
    for (const note of recommendation.notes) lines.push(`- ${note}`);
  }
  return lines.join('\n');
}

function buildRecommendationPrompt(input: ModelRecommendationInput, repair?: string): string {
  const planSummary = input.plan
    ? input.plan.tasks.map((task) => ({
        id: task.id,
        role: task.role,
        goal: task.goal,
        providerHint: task.providerHint,
        modelHint: task.modelHint,
        capabilitiesNeeded: task.capabilitiesNeeded,
      }))
    : undefined;
  const catalog = input.candidates.map((profile) => ({
    profileId: profile.id,
    provider: profile.provider,
    modelSelector: profile.model,
    family: profile.family,
    qualityTier: profile.qualityTier,
    movingAlias: profile.movingAlias,
    orchestratorEligible: profile.orchestratorEligible,
    allowedRoles: profile.allowedRoles ?? TASK_ROLES,
    strengths: profile.strengths,
  }));
  return JSON.stringify(
    {
      goal: input.goal,
      ...(planSummary !== undefined ? { plan: planSummary } : {}),
      bootstrapAdvisorProfileId: input.bootstrapAdvisor.id,
      catalog,
      ...(input.feedback !== undefined ? { userFeedback: input.feedback } : {}),
      ...(repair !== undefined
        ? { repair: `Previous output was invalid: ${repair}. Return a corrected object.` }
        : {}),
      outputContract: {
        version: 1,
        orchestrator: { profileId: 'catalog profileId', reason: 'short reason', confidence: 0.9 },
        roles: TASK_ROLES.map((role) => ({
          role,
          profileId: 'catalog profileId',
          reason: 'short reason',
          confidence: 0.9,
        })),
        notes: ['optional note'],
      },
    },
    null,
    2,
  );
}

function renderEntry(
  entry: ModelRecommendationEntry,
  profile: ResolvedModelProfile | undefined,
): string {
  const target = profile
    ? `${profile.id} (${profile.provider}/${profile.model}, ${profile.qualityTier})`
    : entry.profileId;
  return `${target} · confidence ${entry.confidence.toFixed(2)} · ${entry.reason}`;
}
