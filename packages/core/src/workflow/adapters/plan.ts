import { PlanSchema, type Plan, type Task } from '../../plan/schema.js';

import {
  WorkflowAdapterError,
  canonicalNodeKey,
  compareText,
  compileAdaptedWorkflowV1,
  jsonPointer,
  makeAdapterTaskNode,
  makeWorkflowDraft,
  workflowDefinitionName,
  type AdaptedWorkflowV1,
} from './common.js';

export const PLAN_WORKFLOW_ADAPTER_ID = 'beaver.plan' as const;
export const PLAN_WORKFLOW_ADAPTER_VERSION = '1' as const;

export interface CompilePlanWorkflowV1Input {
  /** Raw Plan object parsed from the exact plan-json source snapshot. */
  readonly plan: unknown;
  readonly sourceSnapshot: unknown;
  readonly policySnapshot: unknown;
  readonly capabilitySnapshot: unknown;
}

export interface PlanAdapterProvenanceV1 {
  readonly sourceKind: 'plan';
  readonly planVersion: number;
  readonly nodeSources: readonly {
    readonly nodeKey: string;
    readonly taskId: string;
    readonly providerHint?: string;
    readonly modelHint?: string;
  }[];
}

export type CompiledPlanWorkflowV1 = AdaptedWorkflowV1<PlanAdapterProvenanceV1>;

/** Pure Plan-to-IR preflight. Routing hints remain provenance, not executable model pins. */
export function compilePlanWorkflowV1(input: CompilePlanWorkflowV1Input): CompiledPlanWorkflowV1 {
  const parsed = PlanSchema.safeParse(input.plan);
  if (!parsed.success) {
    throw new WorkflowAdapterError(
      parsed.error.issues.map((issue) => ({
        code: 'PLAN_INVALID',
        path: `/plan${jsonPointer(issue.path)}`,
        message: issue.message,
      })),
    );
  }
  const plan = parsed.data;
  if (plan.tasks.length === 0) {
    throw new WorkflowAdapterError([
      { code: 'PLAN_EMPTY', path: '/plan/tasks', message: 'a Plan must contain at least one task' },
    ]);
  }
  assertPlanAcceptance(plan);

  const orderedTasks = lexicalTopologicalTasks(plan);
  const nodeKeyByTaskId = new Map(
    orderedTasks.map((task, index) => [task.id, canonicalNodeKey(index, orderedTasks.length)]),
  );
  const nodes = orderedTasks.map((task) =>
    makeAdapterTaskNode({
      nodeKey: nodeKeyByTaskId.get(task.id)!,
      role: task.role,
      goal: task.goal,
      prompt: task.prompt,
      needs: task.dependsOn.map((dependency) => nodeKeyByTaskId.get(dependency)!),
      acceptance: task.acceptanceCriteria,
      capabilities: task.capabilitiesNeeded,
    }),
  );
  const provenance: PlanAdapterProvenanceV1 = {
    sourceKind: 'plan',
    planVersion: plan.version,
    nodeSources: orderedTasks.map((task) => ({
      nodeKey: nodeKeyByTaskId.get(task.id)!,
      taskId: task.id,
      ...(task.providerHint !== undefined && { providerHint: task.providerHint }),
      ...(task.modelHint !== undefined && { modelHint: task.modelHint }),
    })),
  };

  return compileAdaptedWorkflowV1({
    adapterId: PLAN_WORKFLOW_ADAPTER_ID,
    adapterVersion: PLAN_WORKFLOW_ADAPTER_VERSION,
    draft: makeWorkflowDraft(workflowDefinitionName(plan.goal), nodes),
    sourceDocument: input.plan,
    sourceSnapshot: input.sourceSnapshot,
    policySnapshot: input.policySnapshot,
    capabilitySnapshot: input.capabilitySnapshot,
    provenance,
  });
}

function assertPlanAcceptance(plan: Plan): void {
  const issues = plan.tasks.flatMap((task, taskIndex) => {
    if (task.acceptanceCriteria.length === 0) {
      return [
        {
          code: 'ACCEPTANCE_EMPTY' as const,
          path: `/plan/tasks/${taskIndex}/acceptanceCriteria`,
          message: `task '${task.id}' must have at least one acceptance criterion`,
        },
      ];
    }
    return task.acceptanceCriteria.flatMap((criterion, criterionIndex) =>
      criterion.trim().length === 0
        ? [
            {
              code: 'ACCEPTANCE_EMPTY' as const,
              path: `/plan/tasks/${taskIndex}/acceptanceCriteria/${criterionIndex}`,
              message: `task '${task.id}' has an empty acceptance criterion`,
            },
          ]
        : [],
    );
  });
  if (issues.length > 0) throw new WorkflowAdapterError(issues);
}

function lexicalTopologicalTasks(plan: Plan): Task[] {
  const byId = new Map(plan.tasks.map((task) => [task.id, task]));
  const indegree = new Map(plan.tasks.map((task) => [task.id, task.dependsOn.length]));
  const dependents = new Map(plan.tasks.map((task) => [task.id, [] as string[]]));
  for (const task of plan.tasks) {
    for (const dependency of task.dependsOn) dependents.get(dependency)!.push(task.id);
  }
  for (const values of dependents.values()) values.sort(compareText);

  const ready = plan.tasks
    .filter((task) => task.dependsOn.length === 0)
    .map((task) => task.id)
    .sort(compareText);
  const ordered: Task[] = [];
  while (ready.length > 0) {
    const current = ready.shift()!;
    ordered.push(byId.get(current)!);
    for (const dependent of dependents.get(current) ?? []) {
      const next = indegree.get(dependent)! - 1;
      indegree.set(dependent, next);
      if (next === 0) insertLexically(ready, dependent);
    }
  }
  return ordered;
}

function insertLexically(values: string[], value: string): void {
  let index = 0;
  while (index < values.length && compareText(values[index]!, value) < 0) index += 1;
  values.splice(index, 0, value);
}
