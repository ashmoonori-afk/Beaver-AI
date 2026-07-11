import type { Task, TaskRole } from '../plan/schema.js';
import {
  resolveAndComposeModelPrompt,
  type PromptComponentManifestEntry,
  type ResolvedModelPrompt,
} from '../prompts/composer.js';
import type { PromptPresetRegistry } from '../prompts/presets.js';
import type { ModelRouteSelector } from '../models/schema.js';

import type { ModelRouter, ResolvedModelRoute } from './router.js';

export interface PrepareTaskInvocationInput {
  router: ModelRouter;
  task: Task;
  commonCore: string;
  /** Run-level or invocation-level route override. */
  explicitRoute?: ModelRouteSelector;
  /** User-approved role route recommended by the LLM advisor. */
  recommendedRoute?: ModelRouteSelector;
  rolePrompts?: Partial<Record<TaskRole, string>>;
  presetRegistry?: PromptPresetRegistry;
  explicitPresetId?: string;
}

export interface PreparedTaskInvocation {
  route: ResolvedModelRoute;
  prompt: string;
  systemPrompt: string;
  promptPresetId: string | null;
  usedCoreOverride: boolean;
  componentManifest: readonly PromptComponentManifestEntry[];
}

/**
 * Typed seam between orchestration and provider adapters. Call this for each
 * task dispatch (including retries) so a model change always recomputes both
 * the route and its system prompt.
 */
export function prepareTaskInvocation(input: PrepareTaskInvocationInput): PreparedTaskInvocation {
  const route = input.router.resolve({
    role: input.task.role,
    ...(input.explicitRoute !== undefined ? { explicit: input.explicitRoute } : {}),
    ...(input.recommendedRoute !== undefined ? { recommendation: input.recommendedRoute } : {}),
    task: input.task,
  });
  const resolvedPrompt: ResolvedModelPrompt = resolveAndComposeModelPrompt({
    commonCore: input.commonCore,
    profile: route.profile,
    ...(input.rolePrompts?.[input.task.role] !== undefined
      ? { rolePrompt: input.rolePrompts[input.task.role] }
      : {}),
    ...(input.presetRegistry !== undefined ? { presetRegistry: input.presetRegistry } : {}),
    ...(input.explicitPresetId !== undefined ? { explicitPresetId: input.explicitPresetId } : {}),
  });

  return Object.freeze({
    route,
    prompt: input.task.prompt,
    systemPrompt: resolvedPrompt.prompt,
    promptPresetId: resolvedPrompt.presetId,
    usedCoreOverride: resolvedPrompt.usedCoreOverride,
    componentManifest: resolvedPrompt.componentManifest,
  });
}
