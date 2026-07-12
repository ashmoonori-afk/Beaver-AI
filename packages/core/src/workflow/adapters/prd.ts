import { z } from 'zod';

import { parseAcceptanceChecklist } from '../../prd/parse-acceptance.js';

import {
  WorkflowAdapterError,
  canonicalNodeKey,
  compileAdaptedWorkflowV1,
  jsonPointer,
  makeAdapterTaskNode,
  makeWorkflowDraft,
  workflowDefinitionName,
  type AdaptedWorkflowV1,
} from './common.js';

export const PRD_WORKFLOW_ADAPTER_ID = 'beaver.prd' as const;
export const PRD_WORKFLOW_ADAPTER_VERSION = '1' as const;

export const FrozenPrdSourceV1Schema = z.strictObject({
  apiVersion: z.literal('beaver.prd/v1'),
  kind: z.literal('FrozenPrd'),
  goal: z.string().min(1),
  markdownUtf8: z.string().min(1),
});
export type FrozenPrdSourceV1 = z.infer<typeof FrozenPrdSourceV1Schema>;

export interface CompilePrdWorkflowV1Input {
  /** Immutable, content-addressed PRD object bound to the exact prd-json snapshot. */
  readonly frozenPrd: unknown;
  readonly sourceSnapshot: unknown;
  readonly policySnapshot: unknown;
  readonly capabilitySnapshot: unknown;
}

export interface PrdAdapterProvenanceV1 {
  readonly sourceKind: 'prd';
  readonly nodeSources: readonly {
    readonly nodeKey: string;
    readonly acceptanceIndex: number;
    readonly checkedAtCompile: boolean;
  }[];
}

export type CompiledPrdWorkflowV1 = AdaptedWorkflowV1<PrdAdapterProvenanceV1>;

/** Pure frozen-PRD-to-IR preflight; checkbox state is provenance, never execution truth. */
export function compilePrdWorkflowV1(input: CompilePrdWorkflowV1Input): CompiledPrdWorkflowV1 {
  const parsedSource = FrozenPrdSourceV1Schema.safeParse(input.frozenPrd);
  if (!parsedSource.success) {
    throw new WorkflowAdapterError(
      parsedSource.error.issues.map((issue) => ({
        code: 'PRD_INVALID',
        path: `/frozenPrd${jsonPointer(issue.path)}`,
        message: issue.message,
      })),
    );
  }
  const source = parsedSource.data;
  const acceptance = parseAcceptanceChecklist(source.markdownUtf8);
  if (acceptance.warnings.length > 0) {
    throw new WorkflowAdapterError(
      acceptance.warnings.map((warning, index) => ({
        code: 'PRD_ACCEPTANCE_MALFORMED',
        path: `/frozenPrd/markdownUtf8/acceptanceWarnings/${index}`,
        message: `malformed acceptance checklist item: ${warning}`,
      })),
    );
  }
  if (acceptance.items.length === 0) {
    throw new WorkflowAdapterError([
      {
        code: 'PRD_ACCEPTANCE_EMPTY',
        path: '/frozenPrd/markdownUtf8',
        message: 'frozen PRD must contain at least one parseable Acceptance checklist item',
      },
    ]);
  }

  const nodes = acceptance.items.map((item, index) => {
    const nodeKey = canonicalNodeKey(index, acceptance.items.length);
    return makeAdapterTaskNode({
      nodeKey,
      role: 'coder',
      goal: item.text,
      prompt: item.text,
      needs: index === 0 ? [] : [canonicalNodeKey(index - 1, acceptance.items.length)],
      acceptance: [item.text],
      capabilities: ['file-edit'],
    });
  });
  const provenance: PrdAdapterProvenanceV1 = {
    sourceKind: 'prd',
    nodeSources: acceptance.items.map((item, index) => ({
      nodeKey: canonicalNodeKey(index, acceptance.items.length),
      acceptanceIndex: item.idx,
      checkedAtCompile: item.done,
    })),
  };

  return compileAdaptedWorkflowV1({
    adapterId: PRD_WORKFLOW_ADAPTER_ID,
    adapterVersion: PRD_WORKFLOW_ADAPTER_VERSION,
    draft: makeWorkflowDraft(workflowDefinitionName(source.goal), nodes),
    sourceDocument: input.frozenPrd,
    sourceSnapshot: input.sourceSnapshot,
    policySnapshot: input.policySnapshot,
    capabilitySnapshot: input.capabilitySnapshot,
    provenance,
  });
}
