// Pre-coder handoff validation (Phase 7.3).
//
// Between PLAN_APPROVED and TASK_DISPATCHED the orchestrator runs every
// validator below. Any failure is collected into a HandoffError list;
// callers (loop.ts) post an `escalation` checkpoint with the violation
// summary instead of dispatching a coder.
//
// Each validator is a small, named function so a violation has a
// single-blame source. New validators are added to VALIDATORS — no
// `if (kind === 'X')` cascades.

import { findPlanCycle } from '../plan/cycle.js';
import type { Plan, TaskRole } from '../plan/schema.js';
import { DEFAULT_ROLE_PROVIDER } from '../routing/defaults.js';
import type { ModelProviderId } from '../models/schema.js';

export type ProviderId = ModelProviderId;

/** Per-role default provider, derived from D10 (the role × provider matrix). */
export const ROLE_DEFAULT_PROVIDER: Readonly<Record<TaskRole, ProviderId>> = DEFAULT_ROLE_PROVIDER;

/** Providers each role is allowed to use (default + alternates). */
export const ROLE_ALLOWED_PROVIDERS: Record<TaskRole, readonly ProviderId[]> = {
  planner: ['claude-code', 'codex'],
  coder: ['claude-code', 'codex'],
  reviewer: ['claude-code', 'codex'],
  tester: ['claude-code', 'codex'],
  integrator: ['claude-code', 'codex'],
  summarizer: ['claude-code', 'codex'],
};

export interface HandoffError {
  /** Validator that flagged. Stable identifier for the UI. */
  validator: string;
  /** Task id, or '<plan>' for plan-level violations. */
  scope: string;
  message: string;
}

export type HandoffResult = { ok: true } | { ok: false; errors: readonly HandoffError[] };

type Validator = (plan: Plan) => readonly HandoffError[];

const VALIDATORS: readonly Validator[] = [
  validateNonEmptyTasks,
  validateNoDependencyCycle,
  validateRoleProviderMatch,
];

/** Run every validator and merge the results. */
export function validateHandoff(plan: Plan): HandoffResult {
  const errors: HandoffError[] = [];
  for (const v of VALIDATORS) {
    errors.push(...v(plan));
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

// --- validators -------------------------------------------------------

function validateNonEmptyTasks(plan: Plan): readonly HandoffError[] {
  if (plan.tasks.length === 0) {
    return [
      {
        validator: 'non-empty-tasks',
        scope: '<plan>',
        message: 'plan has zero tasks; nothing to dispatch',
      },
    ];
  }
  return [];
}

function validateNoDependencyCycle(plan: Plan): readonly HandoffError[] {
  const cycle = findPlanCycle(plan.tasks);
  if (cycle) {
    return [
      {
        validator: 'no-dependency-cycle',
        scope: '<plan>',
        message: `dependency cycle: ${cycle.join(' -> ')}`,
      },
    ];
  }
  return [];
}

function validateRoleProviderMatch(plan: Plan): readonly HandoffError[] {
  const errors: HandoffError[] = [];
  for (const task of plan.tasks) {
    if (!task.providerHint) continue;
    const allowed = ROLE_ALLOWED_PROVIDERS[task.role];
    if (!allowed.includes(task.providerHint as ProviderId)) {
      errors.push({
        validator: 'role-provider-match',
        scope: task.id,
        message: `role '${task.role}' is not allowed to use provider '${task.providerHint}' (allowed: ${allowed.join(', ')})`,
      });
    }
  }
  return errors;
}
