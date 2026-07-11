// Provider/adapter contract per docs/architecture/provider-adapters.md.
//
// Schemas use zod (single source of truth); types are inferred via z.infer.
// Behavior-bearing shapes (ProviderAdapter, function/abstract fields of
// RunOptions) are TS interfaces because they cannot be expressed in zod.

import { z } from 'zod';

import { ArtifactRefSchema } from './artifact.js';
import type { AgentEvent } from './event.js';
import type { ToolSpec } from './tool.js';
import { UsageSchema, type Usage, type CostEstimate } from './usage.js';

// Capabilities — provider-adapters.md §Capabilities.
export const CAPABILITIES = ['file-edit', 'web', 'sandbox', 'custom-tools', 'streaming'] as const;
export const CapabilitySchema = z.enum(CAPABILITIES);
export type Capability = z.infer<typeof CapabilitySchema>;

export const CapabilitiesSchema = z.array(CapabilitySchema);
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

/** How Beaver's composed instruction reaches the provider for this adapter instance. */
export const PROMPT_DELIVERY_MODES = ['system-append', 'user-prefix', 'unknown'] as const;
export const PromptDeliveryModeSchema = z.enum(PROMPT_DELIVERY_MODES);
export type PromptDeliveryMode = z.infer<typeof PromptDeliveryModeSchema>;

// RunStatus — provider-adapters.md RunResult.status.
export const RUN_STATUSES = ['ok', 'failed', 'timeout', 'aborted'] as const;
export const RunStatusSchema = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatusSchema>;

// RunOptions — provider-adapters.md interface.
export interface RunOptions {
  prompt: string;
  workdir: string;
  /** Exact upstream model selected by the model router. */
  model?: string;
  systemPrompt?: string;
  tools?: ToolSpec[];
  timeoutMs?: number;
  /** Restrict native provider tools to non-mutating workspace access. */
  readOnly?: boolean;
  onEvent?: (event: AgentEvent) => void;
  signal?: AbortSignal;
}

// RunResult — provider-adapters.md interface.
export const RunResultSchema = z.object({
  status: RunStatusSchema,
  summary: z.string(),
  artifacts: z.array(ArtifactRefSchema),
  usage: UsageSchema,
  finalAssistantMessage: z.string().optional(),
  evidence: z
    .object({
      workspaceDiff: z.string(),
      verificationOutput: z.string().optional(),
    })
    .optional(),
  rawTranscriptPath: z.string().min(1),
});
export type RunResult = z.infer<typeof RunResultSchema>;

// ProviderAdapter — methods cannot be expressed in zod.
export interface ProviderAdapter {
  readonly name: string;
  readonly capabilities: Capabilities;
  /** Per-instance transport semantics; custom adapters should report `unknown` when unspecified. */
  readonly promptDeliveryMode?: PromptDeliveryMode;
  run(opts: RunOptions): Promise<RunResult>;
  cost(usage: Usage): CostEstimate;
}
