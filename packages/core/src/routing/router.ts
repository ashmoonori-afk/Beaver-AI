import { TASK_ROLES, type TaskRole } from '../plan/schema.js';
import { ModelProviderIdSchema, type ModelRouteSelector } from '../models/schema.js';
import type { ModelRegistry } from '../models/registry.js';
import type { ResolvedModelProfile } from '../models/schema.js';

export const MODEL_ROUTE_SOURCES = [
  'explicit',
  'recommendation',
  'orchestrator',
  'task',
  'role',
  'default',
] as const;
export type ModelRouteSource = (typeof MODEL_ROUTE_SOURCES)[number];

export interface TaskModelHints {
  /** Existing Plan field; provider-only hints select that provider's default profile. */
  providerHint?: string | undefined;
  /** Optional Plan field for an exact provider/model or globally unique model resolution. */
  modelHint?: string | undefined;
}

export interface ModelRouterOptions {
  registry: ModelRegistry;
  defaultRoute?: ModelRouteSelector;
  roleRoutes?: Partial<Record<TaskRole, ModelRouteSelector>>;
}

export interface ResolveModelRouteInput {
  role: TaskRole;
  /** Run/invocation override. Always wins when present. */
  explicit?: ModelRouteSelector;
  /** User-approved LLM recommendation. Wins over planner-authored task hints. */
  recommendation?: ModelRouteSelector;
  task?: TaskModelHints;
}

export interface ResolvedModelRoute {
  readonly role: TaskRole;
  readonly source: ModelRouteSource;
  readonly profile: ResolvedModelProfile;
  readonly profileId: string;
  readonly provider: ResolvedModelProfile['provider'];
  readonly model: string;
  readonly family: ResolvedModelProfile['family'];
}

export class ModelRoutingError extends Error {
  override readonly name = 'ModelRoutingError';
}

function routeFromProfile(
  role: TaskRole,
  source: ModelRouteSource,
  profile: ResolvedModelProfile,
): ResolvedModelRoute {
  return Object.freeze({
    role,
    source,
    profile,
    profileId: profile.id,
    provider: profile.provider,
    model: profile.model,
    family: profile.family,
  });
}

function selectorFromTask(task: TaskModelHints | undefined): ModelRouteSelector | undefined {
  if (!task || (task.providerHint === undefined && task.modelHint === undefined)) return undefined;

  if (task.providerHint !== undefined) {
    const provider = ModelProviderIdSchema.safeParse(task.providerHint);
    if (!provider.success) {
      throw new ModelRoutingError(`unsupported task provider hint '${task.providerHint}'`);
    }
    return task.modelHint !== undefined
      ? { provider: provider.data, model: task.modelHint }
      : { provider: provider.data };
  }
  return { model: task.modelHint as string };
}

/**
 * Deterministic per-role resolver.
 *
 * Precedence is intentionally candidate-based instead of field-merging:
 * explicit override > approved recommendation > task hint > role configuration > registry default.
 * An invalid high-precedence candidate throws rather than silently falling
 * through to a cheaper or less capable model.
 */
export class ModelRouter {
  private readonly registry: ModelRegistry;
  private readonly defaultProfile: ResolvedModelProfile;
  private readonly roleProfiles: Partial<Record<TaskRole, ResolvedModelProfile>>;

  constructor(options: ModelRouterOptions) {
    this.registry = options.registry;
    this.defaultProfile =
      options.defaultRoute !== undefined
        ? options.registry.resolve(options.defaultRoute)
        : options.registry.getDefault();

    const roleProfiles: Partial<Record<TaskRole, ResolvedModelProfile>> = {};
    for (const role of TASK_ROLES) {
      const selector = options.roleRoutes?.[role];
      if (selector !== undefined) roleProfiles[role] = options.registry.resolve(selector);
    }
    this.roleProfiles = Object.freeze(roleProfiles);
  }

  resolve(input: ResolveModelRouteInput): ResolvedModelRoute {
    if (input.explicit !== undefined) {
      return routeFromProfile(input.role, 'explicit', this.registry.resolve(input.explicit));
    }

    if (input.recommendation !== undefined) {
      return routeFromProfile(
        input.role,
        'recommendation',
        this.registry.resolve(input.recommendation),
      );
    }

    const taskSelector = selectorFromTask(input.task);
    if (taskSelector !== undefined) {
      return routeFromProfile(input.role, 'task', this.registry.resolve(taskSelector));
    }

    const roleProfile = this.roleProfiles[input.role];
    if (roleProfile !== undefined) {
      return routeFromProfile(input.role, 'role', roleProfile);
    }

    return routeFromProfile(input.role, 'default', this.defaultProfile);
  }

  listCandidates(selector?: ModelRouteSelector): readonly ResolvedModelProfile[] {
    return this.registry.listCandidates(selector);
  }

  /** Select the frontier-preferred model that bootstraps planning and advice. */
  resolveOrchestrator(selector?: ModelRouteSelector): ResolvedModelRoute {
    return routeFromProfile(
      'planner',
      'orchestrator',
      this.registry.recommendOrchestrator(selector),
    );
  }
}
