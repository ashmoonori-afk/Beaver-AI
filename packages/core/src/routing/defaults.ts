import type { TaskRole } from '../plan/schema.js';
import { DEFAULT_MODEL_PROFILE_IDS, createDefaultModelRegistry } from '../models/defaults.js';
import type { ModelProviderId, ModelRouteSelector } from '../models/schema.js';

import { ModelRouter } from './router.js';

/** Keeps the historical provider matrix while making its model choice explicit. */
export const DEFAULT_ROLE_PROVIDER: Readonly<Record<TaskRole, ModelProviderId>> = Object.freeze({
  planner: 'claude-code',
  coder: 'codex',
  reviewer: 'claude-code',
  tester: 'claude-code',
  integrator: 'claude-code',
  summarizer: 'claude-code',
});

export const DEFAULT_ROLE_ROUTES: Readonly<Record<TaskRole, ModelRouteSelector>> = Object.freeze({
  planner: { profileId: DEFAULT_MODEL_PROFILE_IDS.claude },
  coder: { profileId: DEFAULT_MODEL_PROFILE_IDS.codex },
  reviewer: { profileId: DEFAULT_MODEL_PROFILE_IDS.claude },
  tester: { profileId: DEFAULT_MODEL_PROFILE_IDS.claude },
  integrator: { profileId: DEFAULT_MODEL_PROFILE_IDS.claude },
  summarizer: { profileId: DEFAULT_MODEL_PROFILE_IDS.claude },
});

export function createDefaultModelRouter(): ModelRouter {
  return new ModelRouter({
    registry: createDefaultModelRegistry(),
    defaultRoute: { profileId: DEFAULT_MODEL_PROFILE_IDS.claude },
    roleRoutes: DEFAULT_ROLE_ROUTES,
  });
}
