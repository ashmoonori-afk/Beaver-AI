import { canonicalJson, deepFreeze, sha256Id } from '../canonical-json.js';
import { WorkflowDraftV1Schema, type WorkflowDraftV1, type WorkflowTaskRole } from '../schema.js';
import { compileWorkflowDraftV1, type CompiledWorkflowBundleV1 } from '../compiler.js';

export const ADAPTER_TASK_MAX_ATTEMPTS = 3 as const;
export const ADAPTER_TASK_TIMEOUT_MS = 300_000 as const;

export interface WorkflowAdapterIssue {
  readonly code:
    | 'PLAN_INVALID'
    | 'PLAN_EMPTY'
    | 'ACCEPTANCE_EMPTY'
    | 'PRD_INVALID'
    | 'PRD_ACCEPTANCE_EMPTY'
    | 'PRD_ACCEPTANCE_MALFORMED';
  readonly path: string;
  readonly message: string;
}

export class WorkflowAdapterError extends Error {
  override readonly name = 'WorkflowAdapterError';
  readonly issues: readonly WorkflowAdapterIssue[];

  constructor(issues: readonly WorkflowAdapterIssue[]) {
    const sorted = [...issues]
      .sort(
        (left, right) =>
          compareText(left.path, right.path) ||
          compareText(left.code, right.code) ||
          compareText(left.message, right.message),
      )
      .map((issue) => Object.freeze({ ...issue }));
    super(
      sorted.length === 1
        ? `workflow adapter rejected input: ${sorted[0]!.code} at ${sorted[0]!.path}`
        : `workflow adapter rejected input with ${sorted.length} issues`,
    );
    this.issues = Object.freeze(sorted);
  }
}

export interface WorkflowAdapterReceiptV1<TProvenance> {
  readonly adapterId: string;
  readonly adapterVersion: string;
  readonly sourceHash: `sha256:${string}`;
  readonly normalizedDraftHash: `sha256:${string}`;
  readonly provenance: TProvenance;
}

export interface AdaptedWorkflowV1<TProvenance> {
  readonly compiled: CompiledWorkflowBundleV1;
  readonly receipt: WorkflowAdapterReceiptV1<TProvenance>;
}

interface CompileAdaptedWorkflowInput<TProvenance> {
  adapterId: string;
  adapterVersion: string;
  draft: unknown;
  sourceDocument: unknown;
  sourceSnapshot: unknown;
  policySnapshot: unknown;
  capabilitySnapshot: unknown;
  provenance: TProvenance;
}

/**
 * The sole bridge from a trusted source adapter to the workflow compiler.
 * It owns no provider, database, filesystem, worktree, or Git capability.
 */
export function compileAdaptedWorkflowV1<TProvenance>(
  input: CompileAdaptedWorkflowInput<TProvenance>,
): AdaptedWorkflowV1<TProvenance> {
  const compiled = compileWorkflowDraftV1({
    adapterId: input.adapterId,
    adapterVersion: input.adapterVersion,
    draft: input.draft,
    sourceDocument: input.sourceDocument,
    sourceSnapshot: input.sourceSnapshot,
    policySnapshot: input.policySnapshot,
    capabilitySnapshot: input.capabilitySnapshot,
  });
  const normalizedDraft = WorkflowDraftV1Schema.parse(input.draft);
  const normalizedDraftHash = sha256Id(canonicalJson(normalizedDraft));

  if (
    compiled.adapter.id !== input.adapterId ||
    compiled.adapter.version !== input.adapterVersion ||
    compiled.adapter.normalizedDraftHash !== normalizedDraftHash
  ) {
    throw new Error('compiler returned an adapter receipt that does not bind the normalized draft');
  }

  return deepFreeze({
    compiled,
    receipt: {
      adapterId: compiled.adapter.id,
      adapterVersion: compiled.adapter.version,
      sourceHash: compiled.source.sourceHash,
      normalizedDraftHash: compiled.adapter.normalizedDraftHash,
      provenance: input.provenance,
    },
  });
}

export interface AdapterTaskNodeInput {
  readonly nodeKey: string;
  readonly role: WorkflowTaskRole;
  readonly goal: string;
  readonly prompt: string;
  readonly needs: readonly string[];
  readonly acceptance: readonly string[];
  readonly capabilities: readonly string[];
}

export function makeAdapterTaskNode(input: AdapterTaskNodeInput): unknown {
  return {
    nodeKey: input.nodeKey,
    kind: 'agent',
    role: input.role,
    prompt: normalizeTaskPrompt(input.goal, input.prompt),
    isolation: 'git-worktree',
    needs: [...input.needs].sort(compareText),
    inputs: {},
    outputs: { result: { type: 'agent-result', required: true } },
    requirements: {
      capabilities: [...input.capabilities].sort(compareText),
      credentialRefs: [],
      dataClass: 'source-code',
    },
    retry: {
      maxAttempts: ADAPTER_TASK_MAX_ATTEMPTS,
      retryOn: ['provider.failed', 'provider.timeout', 'review.retry'],
      backoff: { kind: 'none' },
    },
    timeoutMs: ADAPTER_TASK_TIMEOUT_MS,
    obligations: evaluatorObligations(input.acceptance),
  };
}

export function makeWorkflowDraft(definitionName: string, nodes: readonly unknown[]): unknown {
  return {
    definitionName,
    inputs: {},
    policy: {
      maxParallel: 1,
      dataClass: 'source-code',
      approval: 'medium-risk-and-above',
    },
    nodes: [...nodes],
  } satisfies Omit<WorkflowDraftV1, 'nodes'> & { nodes: unknown[] };
}

export function canonicalNodeKey(index: number, total: number): string {
  const width = Math.max(4, String(total).length);
  return `task-${String(index + 1).padStart(width, '0')}`;
}

export function workflowDefinitionName(goal: string): string {
  const normalized = goal
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (normalized.length === 0) return `workflow-${sha256Id(goal).slice(7, 19)}`;
  const prefixed = /^[a-z]/.test(normalized) ? normalized : `workflow-${normalized}`;
  return prefixed.slice(0, 63).replace(/-+$/g, '');
}

export function jsonPointer(path: readonly PropertyKey[]): string {
  return path.length === 0
    ? ''
    : `/${path.map((part) => String(part).replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`;
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function evaluatorObligations(acceptance: readonly string[]) {
  const width = Math.max(4, String(acceptance.length).length);
  return acceptance.map((statement, index) => ({
    kind: 'evaluator' as const,
    obligationId: `acceptance-${String(index + 1).padStart(width, '0')}`,
    statement: statement.trim(),
    evaluatorRole: 'reviewer' as const,
  }));
}

function normalizeTaskPrompt(goal: string, prompt: string): string {
  const normalizedGoal = goal.trim();
  const normalizedPrompt = prompt.trim();
  if (normalizedGoal === normalizedPrompt) return normalizedPrompt;
  return `Goal:\n${normalizedGoal}\n\nInstructions:\n${normalizedPrompt}`;
}
