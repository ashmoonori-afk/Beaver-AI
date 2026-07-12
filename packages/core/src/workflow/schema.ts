import { z } from 'zod';

export const WORKFLOW_API_VERSION = 'beaver.ai/v1' as const;
export const WORKFLOW_IR_VERSION = 'beaver.ir/v1' as const;
export const WORKFLOW_COMPILER_VERSION = 'beaver.workflow-compiler/1' as const;

export const MAX_WORKFLOW_ATTEMPTS = 10;
export const MAX_WORKFLOW_TIMEOUT_MS = 86_400_000;
export const MAX_WORKFLOW_MAP_ITEMS = 10_000;
export const MAX_WORKFLOW_MAP_CONCURRENCY = 128;
export const MAX_WORKFLOW_PARALLELISM = 128;

export const WORKFLOW_NODE_KEY_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
export const WORKFLOW_PORT_KEY_PATTERN = /^[a-z][a-zA-Z0-9_-]{0,62}$/;
export const WORKFLOW_REFERENCE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,254}$/;
export const SHA256_ID_PATTERN = /^sha256:[a-f0-9]{64}$/;

export const WORKFLOW_NODE_KINDS = [
  'llm',
  'agent',
  'approval',
  'command',
  'evaluator',
  'git-integrate',
  'condition',
  'map-agent',
  'subworkflow',
] as const;
export const WorkflowNodeKindSchema = z.enum(WORKFLOW_NODE_KINDS);
export type WorkflowNodeKind = z.infer<typeof WorkflowNodeKindSchema>;

export const WORKFLOW_CAPABILITIES = [
  'file-edit',
  'web',
  'sandbox',
  'custom-tools',
  'streaming',
] as const;
export const WorkflowCapabilitySchema = z.enum(WORKFLOW_CAPABILITIES);
export type WorkflowCapability = z.infer<typeof WorkflowCapabilitySchema>;

export const WORKFLOW_DATA_CLASSES = [
  'public',
  'source-code',
  'internal',
  'confidential',
  'restricted',
] as const;
export const WorkflowDataClassSchema = z.enum(WORKFLOW_DATA_CLASSES);
export type WorkflowDataClass = z.infer<typeof WorkflowDataClassSchema>;

export const WORKFLOW_APPROVAL_POLICIES = ['none', 'medium-risk-and-above', 'all-effects'] as const;
export const WorkflowApprovalPolicySchema = z.enum(WORKFLOW_APPROVAL_POLICIES);
export type WorkflowApprovalPolicy = z.infer<typeof WorkflowApprovalPolicySchema>;

export const WORKFLOW_TASK_ROLES = [
  'planner',
  'coder',
  'reviewer',
  'tester',
  'integrator',
  'summarizer',
] as const;
export const WorkflowTaskRoleSchema = z.enum(WORKFLOW_TASK_ROLES);
export type WorkflowTaskRole = z.infer<typeof WorkflowTaskRoleSchema>;

export const WORKFLOW_VALUE_TYPES = [
  'string',
  'number',
  'boolean',
  'json',
  'json-array',
  'workspace',
  'artifact',
  'plan',
  'prd',
  'agent-result',
  'evidence',
] as const;
export const WorkflowValueTypeSchema = z.enum(WORKFLOW_VALUE_TYPES);
export type WorkflowValueType = z.infer<typeof WorkflowValueTypeSchema>;

export const WorkflowNodeKeySchema = z.string().regex(WORKFLOW_NODE_KEY_PATTERN);
export const WorkflowPortKeySchema = z.string().regex(WORKFLOW_PORT_KEY_PATTERN);
export const WorkflowReferenceSchema = z.string().regex(WORKFLOW_REFERENCE_PATTERN);
export const Sha256IdSchema = z.string().regex(SHA256_ID_PATTERN);

export const WorkflowJsonValueSchema = z.json();
export type WorkflowJsonValue = z.infer<typeof WorkflowJsonValueSchema>;

export const WorkflowPortSchema = z.strictObject({
  type: WorkflowValueTypeSchema,
  required: z.boolean().default(true),
});
export type WorkflowPort = z.infer<typeof WorkflowPortSchema>;

export const WorkflowInputBindingSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('workflow-input'),
    input: WorkflowPortKeySchema,
  }),
  z.strictObject({
    kind: z.literal('node-output'),
    nodeKey: WorkflowNodeKeySchema,
    output: WorkflowPortKeySchema,
  }),
  z.strictObject({
    kind: z.literal('literal'),
    value: WorkflowJsonValueSchema,
  }),
]);
export type WorkflowInputBinding = z.infer<typeof WorkflowInputBindingSchema>;

export const WorkflowConditionPredicateSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('boolean'), value: z.boolean() }),
  z.strictObject({
    kind: z.literal('equals'),
    type: WorkflowValueTypeSchema,
    binding: WorkflowInputBindingSchema,
    value: WorkflowJsonValueSchema,
  }),
]);
export type WorkflowConditionPredicate = z.infer<typeof WorkflowConditionPredicateSchema>;

export const WorkflowNodeInputSchema = z.strictObject({
  type: WorkflowValueTypeSchema,
  binding: WorkflowInputBindingSchema,
});
export type WorkflowNodeInput = z.infer<typeof WorkflowNodeInputSchema>;

export const WORKFLOW_RETRY_REASONS = [
  'provider.failed',
  'provider.timeout',
  'review.retry',
  'command.nonzero',
  'verification.failed',
] as const;
export const WorkflowRetryReasonSchema = z.enum(WORKFLOW_RETRY_REASONS);
export type WorkflowRetryReason = z.infer<typeof WorkflowRetryReasonSchema>;

export const WorkflowRetryBackoffSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({
    kind: z.literal('fixed'),
    delayMs: z.number().int().min(0).max(MAX_WORKFLOW_TIMEOUT_MS),
  }),
  z.strictObject({
    kind: z.literal('exponential'),
    initialDelayMs: z.number().int().min(1).max(MAX_WORKFLOW_TIMEOUT_MS),
    maxDelayMs: z.number().int().min(1).max(MAX_WORKFLOW_TIMEOUT_MS),
    multiplier: z.number().finite().min(1).max(100),
  }),
]);
export type WorkflowRetryBackoff = z.infer<typeof WorkflowRetryBackoffSchema>;

export const WorkflowRetryPolicySchema = z
  .strictObject({
    maxAttempts: z.number().int().min(1).max(MAX_WORKFLOW_ATTEMPTS),
    retryOn: z.array(WorkflowRetryReasonSchema),
    backoff: WorkflowRetryBackoffSchema,
  })
  .default({
    maxAttempts: 3,
    retryOn: ['provider.failed', 'provider.timeout', 'review.retry'],
    backoff: { kind: 'none' },
  });
export type WorkflowRetryPolicy = z.infer<typeof WorkflowRetryPolicySchema>;

export const WorkflowNodeRequirementsSchema = z
  .strictObject({
    capabilities: z.array(WorkflowCapabilitySchema).default([]),
    credentialRefs: z.array(WorkflowReferenceSchema).default([]),
    dataClass: WorkflowDataClassSchema.optional(),
  })
  .default({ capabilities: [], credentialRefs: [] });
export type WorkflowNodeRequirements = z.infer<typeof WorkflowNodeRequirementsSchema>;

const ProofObligationIdSchema = z.string().regex(WORKFLOW_REFERENCE_PATTERN);

export const WorkflowProofObligationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('command'),
    obligationId: ProofObligationIdSchema,
    commandPolicyId: WorkflowReferenceSchema,
    expectedExitCode: z.literal(0).default(0),
  }),
  z.strictObject({
    kind: z.literal('artifact'),
    obligationId: ProofObligationIdSchema,
    artifactKind: WorkflowReferenceSchema,
    pathPolicyId: WorkflowReferenceSchema,
  }),
  z.strictObject({
    kind: z.literal('evaluator'),
    obligationId: ProofObligationIdSchema,
    statement: z.string().trim().min(1),
    evaluatorRole: WorkflowTaskRoleSchema.default('reviewer'),
  }),
]);
export type WorkflowProofObligation = z.infer<typeof WorkflowProofObligationSchema>;

const COMMON_NODE_SHAPE = {
  needs: z.array(WorkflowNodeKeySchema).default([]),
  inputs: z.record(WorkflowPortKeySchema, WorkflowNodeInputSchema).default({}),
  outputs: z.record(WorkflowPortKeySchema, WorkflowPortSchema).default({}),
  requirements: WorkflowNodeRequirementsSchema,
  retry: WorkflowRetryPolicySchema,
  timeoutMs: z.number().int().min(1).max(MAX_WORKFLOW_TIMEOUT_MS).default(300_000),
  obligations: z.array(WorkflowProofObligationSchema).default([]),
  activation: z.enum(['normal', 'compensation-only']).default('normal'),
  compensation: z
    .strictObject({
      nodeKey: WorkflowNodeKeySchema,
      on: z.array(z.enum(['failed', 'cancelled', 'uncertain'])).min(1),
    })
    .optional(),
} as const;

function makeWorkflowNodeSchema(identityShape: Record<string, z.ZodType>) {
  return z.discriminatedUnion('kind', [
    z.strictObject({
      ...identityShape,
      ...COMMON_NODE_SHAPE,
      kind: z.literal('llm'),
      role: WorkflowTaskRoleSchema,
      prompt: z.string().min(1),
      modelPolicy: WorkflowReferenceSchema.optional(),
    }),
    z.strictObject({
      ...identityShape,
      ...COMMON_NODE_SHAPE,
      kind: z.literal('agent'),
      role: WorkflowTaskRoleSchema,
      prompt: z.string().min(1),
      modelPolicy: WorkflowReferenceSchema.optional(),
      isolation: z.enum(['none', 'git-worktree']).default('git-worktree'),
    }),
    z.strictObject({
      ...identityShape,
      ...COMMON_NODE_SHAPE,
      kind: z.literal('approval'),
      checkpointKind: WorkflowReferenceSchema,
      prompt: z.string().min(1),
      allowedResponses: z.array(z.string().trim().min(1)).min(1),
    }),
    z.strictObject({
      ...identityShape,
      ...COMMON_NODE_SHAPE,
      kind: z.literal('command'),
      commandPolicyId: WorkflowReferenceSchema,
    }),
    z.strictObject({
      ...identityShape,
      ...COMMON_NODE_SHAPE,
      kind: z.literal('evaluator'),
      role: WorkflowTaskRoleSchema.default('reviewer'),
      prompt: z.string().min(1),
      modelPolicy: WorkflowReferenceSchema.optional(),
    }),
    z.strictObject({
      ...identityShape,
      ...COMMON_NODE_SHAPE,
      kind: z.literal('git-integrate'),
      strategy: z.enum(['merge', 'squash', 'rebase']).default('merge'),
    }),
    z.strictObject({
      ...identityShape,
      ...COMMON_NODE_SHAPE,
      kind: z.literal('condition'),
      predicate: WorkflowConditionPredicateSchema,
      thenNode: WorkflowNodeKeySchema,
      elseNode: WorkflowNodeKeySchema.optional(),
    }),
    z.strictObject({
      ...identityShape,
      ...COMMON_NODE_SHAPE,
      kind: z.literal('map-agent'),
      over: WorkflowInputBindingSchema,
      itemType: WorkflowValueTypeSchema,
      role: WorkflowTaskRoleSchema,
      prompt: z.string().min(1),
      modelPolicy: WorkflowReferenceSchema.optional(),
      maxItems: z.number().int().min(1).max(MAX_WORKFLOW_MAP_ITEMS),
      maxConcurrency: z.number().int().min(1).max(MAX_WORKFLOW_MAP_CONCURRENCY),
    }),
    z.strictObject({
      ...identityShape,
      ...COMMON_NODE_SHAPE,
      kind: z.literal('subworkflow'),
      definitionId: WorkflowReferenceSchema,
      versionId: WorkflowReferenceSchema,
      irHash: Sha256IdSchema,
    }),
  ]);
}

export const WorkflowNodeSourceSchema = makeWorkflowNodeSchema({});
export type WorkflowNodeSource = z.infer<typeof WorkflowNodeSourceSchema>;
export type WorkflowNodeSourceInput = z.input<typeof WorkflowNodeSourceSchema>;

export type WorkflowNodeDraft = WorkflowNodeSource & { nodeKey: string };
export const WorkflowNodeDraftSchema: z.ZodType<WorkflowNodeDraft> = makeWorkflowNodeSchema({
  nodeKey: WorkflowNodeKeySchema,
}) as unknown as z.ZodType<WorkflowNodeDraft>;
export type WorkflowNodeDraftInput = WorkflowNodeSourceInput & { nodeKey: string };

export const WorkflowPolicySchema = z
  .strictObject({
    maxParallel: z.number().int().min(1).max(MAX_WORKFLOW_PARALLELISM).default(1),
    dataClass: WorkflowDataClassSchema.default('source-code'),
    approval: WorkflowApprovalPolicySchema.default('medium-risk-and-above'),
  })
  .default({
    maxParallel: 1,
    dataClass: 'source-code',
    approval: 'medium-risk-and-above',
  });
export type WorkflowPolicy = z.infer<typeof WorkflowPolicySchema>;

export const WorkflowDraftV1Schema = z.strictObject({
  definitionName: z.string().regex(WORKFLOW_NODE_KEY_PATTERN),
  inputs: z.record(WorkflowPortKeySchema, WorkflowPortSchema).default({}),
  policy: WorkflowPolicySchema,
  nodes: z.array(WorkflowNodeDraftSchema),
});
export type WorkflowDraftV1 = z.infer<typeof WorkflowDraftV1Schema>;
export type WorkflowDraftV1Input = z.input<typeof WorkflowDraftV1Schema>;

export const WorkflowSourceV1Schema = z.strictObject({
  apiVersion: z.literal(WORKFLOW_API_VERSION),
  kind: z.literal('Workflow'),
  metadata: z.strictObject({
    name: z.string().regex(WORKFLOW_NODE_KEY_PATTERN),
  }),
  spec: z.strictObject({
    inputs: z.record(WorkflowPortKeySchema, WorkflowPortSchema).default({}),
    policy: WorkflowPolicySchema,
    nodes: z.record(WorkflowNodeKeySchema, WorkflowNodeSourceSchema),
  }),
});
export type WorkflowSourceV1 = z.infer<typeof WorkflowSourceV1Schema>;
export type WorkflowSourceV1Input = z.input<typeof WorkflowSourceV1Schema>;

export const WORKFLOW_SOURCE_KINDS = ['workflow', 'plan', 'prd'] as const;
export const WORKFLOW_SOURCE_FORMATS = ['json', 'yaml', 'plan-json', 'prd-json'] as const;

export const WorkflowSourceSnapshotInputV1Schema = z.strictObject({
  artifactId: WorkflowReferenceSchema,
  kind: z.enum(WORKFLOW_SOURCE_KINDS),
  format: z.enum(WORKFLOW_SOURCE_FORMATS),
  bodyUtf8: z.string().min(1),
});
export type WorkflowSourceSnapshotInputV1 = z.infer<typeof WorkflowSourceSnapshotInputV1Schema>;

export const WorkflowCompilePolicySnapshotV1Schema = z.strictObject({
  snapshotId: WorkflowReferenceSchema,
  maxParallel: z.number().int().min(1).max(MAX_WORKFLOW_PARALLELISM),
  maxAttemptsPerNode: z.number().int().min(1).max(MAX_WORKFLOW_ATTEMPTS),
  maxTimeoutMs: z.number().int().min(1).max(MAX_WORKFLOW_TIMEOUT_MS),
  maxMapItems: z.number().int().min(1).max(MAX_WORKFLOW_MAP_ITEMS),
  maxMapConcurrency: z.number().int().min(1).max(MAX_WORKFLOW_MAP_CONCURRENCY),
  allowedNodeKinds: z.array(WorkflowNodeKindSchema).min(1),
  allowedDataClasses: z.array(WorkflowDataClassSchema).min(1),
  minimumApproval: WorkflowApprovalPolicySchema.default('medium-risk-and-above'),
  modelPolicyIds: z.array(WorkflowReferenceSchema).default([]),
  commandPolicyIds: z.array(WorkflowReferenceSchema).default([]),
  pathPolicyIds: z.array(WorkflowReferenceSchema).default([]),
  subworkflowPins: z
    .array(
      z.strictObject({
        definitionId: WorkflowReferenceSchema,
        versionId: WorkflowReferenceSchema,
        irHash: Sha256IdSchema,
      }),
    )
    .default([]),
});
export type WorkflowCompilePolicySnapshotV1 = z.infer<typeof WorkflowCompilePolicySnapshotV1Schema>;

export const WorkflowCapabilitySnapshotV1Schema = z.strictObject({
  snapshotId: WorkflowReferenceSchema,
  availableCapabilities: z.array(WorkflowCapabilitySchema),
  availableCredentialRefs: z.array(WorkflowReferenceSchema),
});
export type WorkflowCapabilitySnapshotV1 = z.infer<typeof WorkflowCapabilitySnapshotV1Schema>;

export const WorkflowAdapterIdentityV1Schema = z.strictObject({
  id: WorkflowReferenceSchema,
  version: WorkflowReferenceSchema,
  normalizedDraftHash: Sha256IdSchema,
});
export type WorkflowAdapterIdentityV1 = z.infer<typeof WorkflowAdapterIdentityV1Schema>;

export const CompiledWorkflowIRV1Schema = z.strictObject({
  irVersion: z.literal(WORKFLOW_IR_VERSION),
  definitionName: z.string().regex(WORKFLOW_NODE_KEY_PATTERN),
  inputs: z.record(WorkflowPortKeySchema, WorkflowPortSchema),
  policy: WorkflowPolicySchema,
  nodes: z.array(WorkflowNodeDraftSchema),
  topologicalOrder: z.array(WorkflowNodeKeySchema),
});
export type CompiledWorkflowIRV1 = z.infer<typeof CompiledWorkflowIRV1Schema>;
