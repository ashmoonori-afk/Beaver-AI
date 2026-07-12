import { z } from 'zod';

export const WORKFLOW_EVENT_TYPES = [
  'workflow.compiled',
  'run.created',
  'run.state.changed',
  'run.cancellation.requested',
  'run.forked',
  'run.terminal',
  'model.recommendation.proposed',
  'model.routes.approved',
  'prompt.resolved',
  'context.manifest.resolved',
  'node.ready',
  'node.started',
  'node.waiting',
  'node.completed',
  'node.failed',
  'node.cancelled',
  'node.uncertain',
  'attempt.leased',
  'attempt.recovered',
  'attempt.started',
  'attempt.waiting',
  'attempt.succeeded',
  'attempt.failed',
  'attempt.cancelled',
  'attempt.uncertain',
  'guard.decided',
  'invocation.started',
  'invocation.succeeded',
  'invocation.failed',
  'invocation.uncertain',
  'effect.prepared',
  'effect.committed',
  'effect.failed',
  'effect.denied',
  'effect.cancelled',
  'effect.uncertain',
  'effect.compensated',
  'evidence.bundle.ready',
  'evaluation.captured',
  'checkpoint.opened',
  'checkpoint.decided',
  'checkpoint.expired',
  'checkpoint.cancelled',
] as const;

export const WorkflowEventTypeSchema = z.enum(WORKFLOW_EVENT_TYPES);
export type WorkflowEventType = z.infer<typeof WorkflowEventTypeSchema>;

export const WORKFLOW_RUN_STATES = [
  'PENDING',
  'RUNNING',
  'WAITING_APPROVAL',
  'PAUSED',
  'CANCEL_REQUESTED',
  'UNCERTAIN',
  'COMPLETED',
  'FAILED',
  'ABORTED',
] as const;

export const WorkflowRunStateSchema = z.enum(WORKFLOW_RUN_STATES);
export type WorkflowRunState = z.infer<typeof WorkflowRunStateSchema>;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    JsonObjectSchema,
  ]),
);

export const JsonObjectSchema: z.ZodType<JsonObject> = z.record(z.string(), JsonValueSchema);

const EventFactPayloadSchema = z.object({}).passthrough();
const FailurePayloadSchema = z.object({ failureCode: z.string().min(1) }).passthrough();
const UncertainPayloadSchema = z.object({ reason: z.string().min(1) }).passthrough();
const CheckpointIdentityPayloadSchema = z
  .object({
    checkpointId: z.string().min(1),
    kind: z.string().min(1),
    ownerKind: z.enum(['run', 'node', 'effect']),
    ownerId: z.string().min(1),
    generation: z.number().int().nonnegative(),
    payloadDigest: z.string().min(1),
  })
  .passthrough();
const EffectIdentityPayloadSchema = z
  .object({
    effectId: z.string().min(1),
    effectKey: z.string().min(1),
    requestDigest: z.string().min(1),
  })
  .passthrough();

export const WorkflowEventPayloadSchemas = {
  'workflow.compiled': z
    .object({
      sourceHash: z.string().min(1),
      irHash: z.string().min(1),
      compilerVersion: z.string().min(1),
    })
    .passthrough(),
  'run.created': z.object({ goalDigest: z.string().min(1) }).passthrough(),
  'run.state.changed': z
    .object({
      from: WorkflowRunStateSchema,
      to: WorkflowRunStateSchema,
      reasonCode: z.string().min(1).optional(),
    })
    .passthrough(),
  'run.cancellation.requested': z
    .object({
      requestId: z.string().min(1),
      requestedBy: z.string().min(1),
      reason: z
        .string()
        .min(1)
        .refine((value) => value.trim().length > 0, 'reason must contain non-whitespace')
        .optional(),
    })
    .passthrough(),
  'run.forked': z
    .object({ sourceRunId: z.string().min(1), atNodeKey: z.string().min(1) })
    .passthrough(),
  'run.terminal': z.object({ state: z.enum(['COMPLETED', 'FAILED', 'ABORTED']) }).passthrough(),
  'model.recommendation.proposed': z
    .object({ recommendationId: z.string().min(1), catalogSnapshotId: z.string().min(1) })
    .passthrough(),
  'model.routes.approved': z
    .object({
      routeSetId: z.string().min(1),
      recommendationId: z.string().min(1),
      approvalGrantId: z.string().min(1),
    })
    .passthrough(),
  'prompt.resolved': z
    .object({
      promptManifestId: z.string().min(1),
      promptDigest: z.string().min(1),
      profileId: z.string().min(1),
      presetId: z.string().min(1),
    })
    .passthrough(),
  'context.manifest.resolved': z
    .object({ contextManifestId: z.string().min(1), contextDigest: z.string().min(1) })
    .passthrough(),
  'node.ready': EventFactPayloadSchema,
  'node.started': EventFactPayloadSchema,
  'node.waiting': z.object({ reasonCode: z.string().min(1) }).passthrough(),
  'node.completed': z.object({ outputDigest: z.string().min(1) }).passthrough(),
  'node.failed': FailurePayloadSchema,
  'node.cancelled': z.object({ reasonCode: z.string().min(1) }).passthrough(),
  'node.uncertain': UncertainPayloadSchema,
  'attempt.leased': z
    .object({
      leaseOwner: z.string().min(1),
      leaseEpoch: z.number().int().nonnegative(),
      leaseExpiresAt: z.string().min(1),
    })
    .passthrough(),
  'attempt.recovered': z
    .object({
      leaseOwner: z.string().min(1),
      leaseEpoch: z.number().int().nonnegative(),
      recoveryPoint: z.string().min(1),
    })
    .passthrough(),
  'attempt.started': EventFactPayloadSchema,
  'attempt.waiting': z.object({ reasonCode: z.string().min(1) }).passthrough(),
  'attempt.succeeded': z.object({ resultDigest: z.string().min(1) }).passthrough(),
  'attempt.failed': FailurePayloadSchema,
  'attempt.cancelled': z.object({ reasonCode: z.string().min(1) }).passthrough(),
  'attempt.uncertain': UncertainPayloadSchema,
  'guard.decided': z
    .object({
      guardDecisionId: z.string().min(1),
      phase: z.enum([
        'run.preflight',
        'route.before-approval',
        'node.before-invoke',
        'effect.before-execute',
      ]),
      decision: z.enum(['allow', 'deny', 'approval-required']),
      payloadDigest: z.string().min(1),
      policySnapshotHash: z.string().min(1),
    })
    .passthrough(),
  'invocation.started': z
    .object({ invocationId: z.string().min(1), requestDigest: z.string().min(1) })
    .passthrough(),
  'invocation.succeeded': z
    .object({ invocationId: z.string().min(1), resultDigest: z.string().min(1) })
    .passthrough(),
  'invocation.failed': z
    .object({ invocationId: z.string().min(1), failureCode: z.string().min(1) })
    .passthrough(),
  'invocation.uncertain': z
    .object({ invocationId: z.string().min(1), reason: z.string().min(1) })
    .passthrough(),
  'effect.prepared': EffectIdentityPayloadSchema,
  'effect.committed': EffectIdentityPayloadSchema.extend({ resultDigest: z.string().min(1) }),
  'effect.failed': EffectIdentityPayloadSchema.extend({ failureCode: z.string().min(1) }),
  'effect.denied': EffectIdentityPayloadSchema.extend({ reasonCode: z.string().min(1) }),
  'effect.cancelled': EffectIdentityPayloadSchema.extend({ reasonCode: z.string().min(1) }),
  'effect.uncertain': EffectIdentityPayloadSchema.extend({ reason: z.string().min(1) }),
  'effect.compensated': EffectIdentityPayloadSchema.extend({
    compensationEffectId: z.string().min(1),
  }),
  'evidence.bundle.ready': z
    .object({ evidenceBundleId: z.string().min(1), bundleDigest: z.string().min(1) })
    .passthrough(),
  'evaluation.captured': z
    .object({
      evaluationId: z.string().min(1),
      verdict: z.enum(['pass', 'fail', 'inconclusive']),
      evidenceBundleId: z.string().min(1),
    })
    .passthrough(),
  'checkpoint.opened': CheckpointIdentityPayloadSchema,
  'checkpoint.decided': CheckpointIdentityPayloadSchema.extend({
    actorId: z.string().min(1),
    decisionDigest: z.string().min(1),
  }),
  'checkpoint.expired': CheckpointIdentityPayloadSchema,
  'checkpoint.cancelled': CheckpointIdentityPayloadSchema,
} satisfies Record<WorkflowEventType, z.ZodType>;

export type WorkflowEventPayloadByType = {
  [Type in WorkflowEventType]: z.infer<(typeof WorkflowEventPayloadSchemas)[Type]>;
};

export const WorkflowNodeIdentitySchema = z
  .object({
    logicalKey: z.string().min(1),
    nodeRunId: z.string().min(1),
    attemptId: z.string().min(1).optional(),
    ordinal: z.number().int().nonnegative().optional(),
  })
  .strict();
export type WorkflowNodeIdentity = z.infer<typeof WorkflowNodeIdentitySchema>;

export const WorkflowEventCorrelationSchema = z
  .object({
    causationEventId: z.number().int().positive().optional(),
    routeSetId: z.string().min(1).optional(),
    promptManifestId: z.string().min(1).optional(),
    contextManifestId: z.string().min(1).optional(),
    evidenceBundleId: z.string().min(1).optional(),
    checkpointId: z.string().min(1).optional(),
    effectKey: z.string().min(1).optional(),
  })
  .strict();
export type WorkflowEventCorrelation = z.infer<typeof WorkflowEventCorrelationSchema>;

const WorkflowEventBaseSchema = z
  .object({
    specVersion: z.literal('beaver.event/v1'),
    type: WorkflowEventTypeSchema,
    occurredAt: z.string().datetime({ offset: true }),
    executionId: z.string().min(1),
    runId: z.string().min(1),
    workflowVersionId: z.string().min(1),
    irHash: z.string().min(1),
    node: WorkflowNodeIdentitySchema.optional(),
    correlation: WorkflowEventCorrelationSchema.default({}),
    source: z.string().min(1),
    payload: JsonObjectSchema,
  })
  .strict();

export const StoredWorkflowEventPayloadSchema = z
  .object({
    node: WorkflowNodeIdentitySchema.optional(),
    correlation: WorkflowEventCorrelationSchema,
    payload: JsonObjectSchema,
  })
  .strict();

function validateWorkflowEventSemantics(
  value: {
    type: WorkflowEventType;
    node?: WorkflowNodeIdentity | undefined;
    payload: JsonObject;
  },
  context: z.RefinementCtx,
): void {
  const payloadResult = WorkflowEventPayloadSchemas[value.type].safeParse(value.payload);
  if (!payloadResult.success) {
    for (const issue of payloadResult.error.issues) {
      context.addIssue({
        code: 'custom',
        path: ['payload', ...issue.path],
        message: issue.message,
      });
    }
  }
  if (
    (value.type.startsWith('node.') ||
      value.type.startsWith('attempt.') ||
      value.type.startsWith('invocation.') ||
      value.type.startsWith('effect.')) &&
    !value.node
  ) {
    context.addIssue({
      code: 'custom',
      path: ['node'],
      message: `${value.type} requires node identity`,
    });
  }
  if (
    (value.type.startsWith('attempt.') ||
      value.type.startsWith('invocation.') ||
      value.type.startsWith('effect.')) &&
    !value.node?.attemptId
  ) {
    context.addIssue({
      code: 'custom',
      path: ['node', 'attemptId'],
      message: `${value.type} requires attempt identity`,
    });
  }
}

export const WorkflowEventInputSchema = WorkflowEventBaseSchema.omit({ occurredAt: true })
  .extend({ occurredAt: z.string().datetime({ offset: true }).optional() })
  .superRefine(validateWorkflowEventSemantics);
export type WorkflowEventInput = z.input<typeof WorkflowEventInputSchema>;

export const WorkflowEventEnvelopeSchema = WorkflowEventBaseSchema.extend({
  id: z.number().int().positive(),
}).superRefine(validateWorkflowEventSemantics);

export interface WorkflowEventEnvelope<Type extends WorkflowEventType = WorkflowEventType> {
  specVersion: 'beaver.event/v1';
  id: number;
  type: Type;
  occurredAt: string;
  executionId: string;
  runId: string;
  workflowVersionId: string;
  irHash: string;
  node?: WorkflowNodeIdentity;
  correlation: WorkflowEventCorrelation;
  source: string;
  payload: WorkflowEventPayloadByType[Type];
}

export function parseWorkflowEventEnvelope(value: unknown): WorkflowEventEnvelope {
  return WorkflowEventEnvelopeSchema.parse(value) as WorkflowEventEnvelope;
}
