import { z } from 'zod';

import type { JsonValue } from '../../events/schema.js';
import type { AttemptLease, AttemptLeaseStatus } from '../../runtime/lease.js';
import type { WorkflowNodeDraft } from '../schema.js';

export const CORE_EXECUTOR_KINDS = Object.freeze([
  'llm',
  'agent',
  'approval',
  'command',
  'evaluator',
  'git-integrate',
] as const);

export const CoreExecutorKindSchema = z.enum(CORE_EXECUTOR_KINDS);
export type CoreExecutorKind = z.infer<typeof CoreExecutorKindSchema>;
export type CoreWorkflowNode = Extract<WorkflowNodeDraft, { kind: CoreExecutorKind }>;

export interface NodeExecutorContext {
  readonly executionId: string;
  readonly runId: string;
  readonly workflowVersionId: string;
  readonly irHash: string;
  readonly nodeRunId: string;
  readonly nodeSpecHash: string;
  readonly node: CoreWorkflowNode;
  readonly attempt: AttemptLease;
  /** True when the same durable attempt is being resumed after lease expiry. */
  readonly recovered: boolean;
  /** Durable status observed immediately before this lease was claimed. */
  readonly recoveryPoint: 'PENDING' | AttemptLeaseStatus;
  /** Every executor receives a signal, even when the caller did not supply one. */
  readonly signal: AbortSignal;
}

/**
 * There is deliberately no arbitrary `SUCCEEDED` outcome. An executor can
 * only hand an evidence candidate to the scheduler; a trusted evidence
 * committer must atomically persist and bind a passing immutable bundle before
 * the scheduler may project success.
 */
export type NodeExecutorOutcome =
  | { readonly status: 'EVIDENCE_READY'; readonly evidence: unknown }
  | {
      readonly status: 'WAITING';
      readonly reasonCode: string;
      readonly checkpointId?: string;
      readonly resumeToken?: JsonValue;
    }
  | {
      readonly status: 'FAILED';
      readonly failureCode: string;
      readonly failureDetail?: string;
    }
  | { readonly status: 'CANCELLED'; readonly reasonCode: string }
  | { readonly status: 'UNCERTAIN'; readonly reasonCode: string };

const ReasonCodeSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'expected a bounded machine reason code');

export const NodeExecutorOutcomeSchema: z.ZodType<NodeExecutorOutcome> = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('EVIDENCE_READY'),
      evidence: z.unknown(),
    }),
    z.strictObject({
      status: z.literal('WAITING'),
      reasonCode: ReasonCodeSchema,
      checkpointId: z.string().trim().min(1).max(255).optional(),
      resumeToken: z.json().optional(),
    }),
    z.strictObject({
      status: z.literal('FAILED'),
      failureCode: ReasonCodeSchema,
      failureDetail: z.string().max(100_000).optional(),
    }),
    z.strictObject({
      status: z.literal('CANCELLED'),
      reasonCode: ReasonCodeSchema,
    }),
    z.strictObject({
      status: z.literal('UNCERTAIN'),
      reasonCode: ReasonCodeSchema,
    }),
  ],
) as z.ZodType<NodeExecutorOutcome>;

export interface CoreNodeExecutor {
  readonly kind: CoreExecutorKind;
  execute(context: NodeExecutorContext): NodeExecutorOutcome | Promise<NodeExecutorOutcome>;
}

export interface ExecutorRegistry {
  readonly kinds: readonly CoreExecutorKind[];
  get(kind: CoreExecutorKind): CoreNodeExecutor;
}

export class ExecutorRegistryError extends Error {
  override readonly name = 'ExecutorRegistryError';

  constructor(
    readonly code:
      | 'EXECUTOR_KIND_UNSUPPORTED'
      | 'EXECUTOR_KIND_DUPLICATE'
      | 'EXECUTOR_KIND_MISSING',
    readonly kind: string,
  ) {
    super(`${code}: ${kind}`);
  }
}

/** Build the exact v1 core registry. Partial registries fail at composition. */
export function createExecutorRegistry(executors: readonly CoreNodeExecutor[]): ExecutorRegistry {
  const byKind = new Map<CoreExecutorKind, CoreNodeExecutor>();

  for (const executor of executors) {
    const parsedKind = CoreExecutorKindSchema.safeParse(executor?.kind);
    if (!parsedKind.success) {
      throw new ExecutorRegistryError(
        'EXECUTOR_KIND_UNSUPPORTED',
        String(executor?.kind ?? '<missing>'),
      );
    }
    if (byKind.has(parsedKind.data)) {
      throw new ExecutorRegistryError('EXECUTOR_KIND_DUPLICATE', parsedKind.data);
    }
    if (typeof executor.execute !== 'function') {
      throw new ExecutorRegistryError('EXECUTOR_KIND_MISSING', parsedKind.data);
    }
    byKind.set(parsedKind.data, Object.freeze(executor));
  }

  for (const kind of CORE_EXECUTOR_KINDS) {
    if (!byKind.has(kind)) {
      throw new ExecutorRegistryError('EXECUTOR_KIND_MISSING', kind);
    }
  }

  return Object.freeze({
    kinds: Object.freeze([...CORE_EXECUTOR_KINDS]),
    get(kind: CoreExecutorKind): CoreNodeExecutor {
      const executor = byKind.get(kind);
      if (!executor) throw new ExecutorRegistryError('EXECUTOR_KIND_MISSING', kind);
      return executor;
    },
  });
}

export function parseNodeExecutorOutcome(value: unknown): NodeExecutorOutcome {
  return NodeExecutorOutcomeSchema.parse(value);
}
