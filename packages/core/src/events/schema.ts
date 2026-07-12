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

export type WorkflowEventPayloadByType = {
  [Type in WorkflowEventType]: JsonObject;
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

export const WorkflowEventInputSchema = WorkflowEventBaseSchema.omit({ occurredAt: true }).extend({
  occurredAt: z.string().datetime({ offset: true }).optional(),
});
export type WorkflowEventInput = z.input<typeof WorkflowEventInputSchema>;

export const WorkflowEventEnvelopeSchema = WorkflowEventBaseSchema.extend({
  id: z.number().int().positive(),
});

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
