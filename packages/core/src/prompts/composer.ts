import { createHash } from 'node:crypto';

import type { ResolvedModelProfile } from '../models/schema.js';

import {
  BEAVER_COMMON_CORE_PROMPT,
  BEAVER_COMMON_CORE_PROMPT_VERSION,
  BEAVER_IMMUTABLE_POLICY_ENVELOPE,
  BEAVER_IMMUTABLE_POLICY_ENVELOPE_VERSION,
} from './defaults.js';
import {
  PromptPresetRegistry,
  createDefaultPromptPresetRegistry,
  type ModelPromptPreset,
} from './presets.js';

export interface PromptSection {
  heading: string;
  content: string;
}

export const PROMPT_COMPONENT_KINDS = [
  'policy-envelope',
  'execution-core',
  'model-tuning',
  'role',
  'task',
  'additional',
] as const;
export type PromptComponentKind = (typeof PROMPT_COMPONENT_KINDS)[number];

export const PROMPT_COMPONENT_SOURCES = ['beaver', 'model-preset', 'invocation'] as const;
export type PromptComponentSource = (typeof PROMPT_COMPONENT_SOURCES)[number];

/** Metadata only: prompt bodies are represented solely by their SHA-256 digest. */
export interface PromptComponentManifestEntry {
  readonly kind: PromptComponentKind;
  readonly id: string;
  readonly version: string;
  readonly source: PromptComponentSource;
  /** Zero-based position in the rendered prompt. */
  readonly order: number;
  readonly sha256: string;
}

export interface ComposeModelPromptInput {
  commonCore: string;
  preset?: ModelPromptPreset;
  rolePrompt?: string;
  taskPrompt?: string;
  additionalSections?: readonly PromptSection[];
}

function renderSection(heading: string, content: string): string {
  return `## ${heading.trim()}\n\n${content.trim()}`;
}

interface PromptComponentDraft {
  kind: PromptComponentKind;
  id: string;
  version: string;
  source: PromptComponentSource;
  rendered: string;
}

interface ComposedPrompt {
  readonly prompt: string;
  readonly componentManifest: readonly PromptComponentManifestEntry[];
}

const INVOCATION_COMPONENT_VERSION = '1.0.0';
const MODEL_PRESET_COMPONENT_VERSION = '1.0.0';

function digestComponent(rendered: string): string {
  return createHash('sha256').update(rendered).digest('hex');
}

function composePromptWithManifest(input: ComposeModelPromptInput): ComposedPrompt {
  const core = (input.preset?.corePrompt ?? input.commonCore).trim();
  if (core.length === 0) throw new Error('model prompt core cannot be empty');
  const usesDefaultExecutionCore =
    input.preset?.corePrompt === undefined &&
    input.commonCore.trim() === BEAVER_COMMON_CORE_PROMPT.trim();

  const components: PromptComponentDraft[] = [
    {
      kind: 'policy-envelope',
      id: 'beaver.policy-envelope',
      version: BEAVER_IMMUTABLE_POLICY_ENVELOPE_VERSION,
      source: 'beaver',
      rendered: BEAVER_IMMUTABLE_POLICY_ENVELOPE.trim(),
    },
    {
      kind: 'execution-core',
      id:
        input.preset?.corePrompt !== undefined
          ? `model-preset.${input.preset.id}.execution-core`
          : usesDefaultExecutionCore
            ? 'beaver.execution-core'
            : 'invocation.execution-core',
      version:
        input.preset?.corePrompt !== undefined
          ? MODEL_PRESET_COMPONENT_VERSION
          : usesDefaultExecutionCore
            ? BEAVER_COMMON_CORE_PROMPT_VERSION
            : INVOCATION_COMPONENT_VERSION,
      source:
        input.preset?.corePrompt !== undefined
          ? 'model-preset'
          : usesDefaultExecutionCore
            ? 'beaver'
            : 'invocation',
      rendered: core,
    },
  ];
  if (input.preset?.tuningSection?.trim()) {
    components.push({
      kind: 'model-tuning',
      id: `model-preset.${input.preset.id}.tuning`,
      version: MODEL_PRESET_COMPONENT_VERSION,
      source: 'model-preset',
      rendered: renderSection('Model tuning', input.preset.tuningSection),
    });
  }
  if (input.rolePrompt?.trim()) {
    components.push({
      kind: 'role',
      id: 'invocation.role',
      version: INVOCATION_COMPONENT_VERSION,
      source: 'invocation',
      rendered: renderSection('Role', input.rolePrompt),
    });
  }
  if (input.taskPrompt?.trim()) {
    components.push({
      kind: 'task',
      id: 'invocation.task',
      version: INVOCATION_COMPONENT_VERSION,
      source: 'invocation',
      rendered: renderSection('Task', input.taskPrompt),
    });
  }
  for (const [index, section] of (input.additionalSections ?? []).entries()) {
    if (section.heading.trim() && section.content.trim()) {
      components.push({
        kind: 'additional',
        id: `invocation.additional.${index}`,
        version: INVOCATION_COMPONENT_VERSION,
        source: 'invocation',
        rendered: renderSection(section.heading, section.content),
      });
    }
  }

  const componentManifest = Object.freeze(
    components.map((component, order) =>
      Object.freeze({
        kind: component.kind,
        id: component.id,
        version: component.version,
        source: component.source,
        order,
        sha256: digestComponent(component.rendered),
      }),
    ),
  );
  return {
    prompt: `${components.map((component) => component.rendered).join('\n\n')}\n`,
    componentManifest,
  };
}

/**
 * Pure composer: immutable policy envelope, replaceable execution core, then
 * model and invocation components in deterministic order.
 */
export function composeModelPrompt(input: ComposeModelPromptInput): string {
  return composePromptWithManifest(input).prompt;
}

export interface ResolveAndComposeModelPromptInput extends Omit<ComposeModelPromptInput, 'preset'> {
  profile: ResolvedModelProfile;
  presetRegistry?: PromptPresetRegistry;
  explicitPresetId?: string;
}

export interface ResolvedModelPrompt {
  prompt: string;
  presetId: string | null;
  usedCoreOverride: boolean;
  componentManifest: readonly PromptComponentManifestEntry[];
}

/** Resolve the active model again on every invocation, then compose its prompt. */
export function resolveAndComposeModelPrompt(
  input: ResolveAndComposeModelPromptInput,
): ResolvedModelPrompt {
  const registry = input.presetRegistry ?? createDefaultPromptPresetRegistry();
  const preset = registry.resolve(input.profile, input.explicitPresetId);
  const composed = composePromptWithManifest({
    commonCore: input.commonCore,
    ...(preset !== undefined ? { preset } : {}),
    ...(input.rolePrompt !== undefined ? { rolePrompt: input.rolePrompt } : {}),
    ...(input.taskPrompt !== undefined ? { taskPrompt: input.taskPrompt } : {}),
    ...(input.additionalSections !== undefined
      ? { additionalSections: input.additionalSections }
      : {}),
  });
  return {
    prompt: composed.prompt,
    presetId: preset?.id ?? null,
    usedCoreOverride: preset?.corePrompt !== undefined,
    componentManifest: composed.componentManifest,
  };
}
