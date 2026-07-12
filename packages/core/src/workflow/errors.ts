export const WORKFLOW_COMPILE_ISSUE_CODES = [
  'SCHEMA_INVALID',
  'SOURCE_SNAPSHOT_INVALID',
  'SOURCE_SNAPSHOT_MISMATCH',
  'SOURCE_KIND_FORMAT_MISMATCH',
  'DUPLICATE_NODE',
  'DUPLICATE_DEPENDENCY',
  'UNKNOWN_DEPENDENCY',
  'SELF_DEPENDENCY',
  'DEPENDENCY_CYCLE',
  'UNKNOWN_WORKFLOW_INPUT',
  'UNKNOWN_NODE_OUTPUT',
  'MISSING_INPUT_DEPENDENCY',
  'TYPE_MISMATCH',
  'OPTIONAL_BINDING_REQUIRED',
  'DUPLICATE_CAPABILITY',
  'DUPLICATE_CREDENTIAL',
  'DUPLICATE_OBLIGATION',
  'DUPLICATE_POLICY_VALUE',
  'CAPABILITY_UNAVAILABLE',
  'CREDENTIAL_UNAVAILABLE',
  'DATA_CLASS_UNAVAILABLE',
  'NODE_KIND_UNAVAILABLE',
  'POLICY_LIMIT_EXCEEDED',
  'APPROVAL_POLICY_DOWNGRADE',
  'POLICY_REFERENCE_UNKNOWN',
  'MAP_CONCURRENCY_EXCEEDS_ITEMS',
  'SUBWORKFLOW_UNPINNED',
  'INVALID_CONTROL_EDGE',
  'INVALID_COMPENSATION',
] as const;

export type WorkflowCompileIssueCode = (typeof WORKFLOW_COMPILE_ISSUE_CODES)[number];

export interface WorkflowCompileIssue {
  readonly code: WorkflowCompileIssueCode;
  /** Stable JSON pointer into the source, draft, or compile snapshot. */
  readonly path: string;
  readonly message: string;
}

export function sortWorkflowCompileIssues(
  issues: readonly WorkflowCompileIssue[],
): WorkflowCompileIssue[] {
  return [...issues].sort(
    (left, right) =>
      compareText(left.path, right.path) ||
      compareText(left.code, right.code) ||
      compareText(left.message, right.message),
  );
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export class WorkflowCompileError extends Error {
  override readonly name = 'WorkflowCompileError';
  readonly issues: readonly WorkflowCompileIssue[];
  readonly sourceHash?: `sha256:${string}`;

  constructor(issues: readonly WorkflowCompileIssue[], sourceHash?: `sha256:${string}`) {
    const sorted = sortWorkflowCompileIssues(issues).map((issue) => Object.freeze({ ...issue }));
    super(
      sorted.length === 1
        ? `workflow compilation failed: ${sorted[0]!.code} at ${sorted[0]!.path}`
        : `workflow compilation failed with ${sorted.length} issues`,
    );
    this.issues = Object.freeze(sorted);
    if (sourceHash !== undefined) this.sourceHash = sourceHash;
  }
}
