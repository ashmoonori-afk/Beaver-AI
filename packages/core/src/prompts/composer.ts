import type { ResolvedModelProfile } from '../models/schema.js';

import {
  PromptPresetRegistry,
  createDefaultPromptPresetRegistry,
  type ModelPromptPreset,
} from './presets.js';

export interface PromptSection {
  heading: string;
  content: string;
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

/** Pure composer: stable common core plus a small model-specific tuning section. */
export function composeModelPrompt(input: ComposeModelPromptInput): string {
  const core = (input.preset?.corePrompt ?? input.commonCore).trim();
  if (core.length === 0) throw new Error('model prompt core cannot be empty');

  const parts = [core];
  if (input.preset?.tuningSection?.trim()) {
    parts.push(renderSection('Model tuning', input.preset.tuningSection));
  }
  if (input.rolePrompt?.trim()) parts.push(renderSection('Role', input.rolePrompt));
  if (input.taskPrompt?.trim()) parts.push(renderSection('Task', input.taskPrompt));
  for (const section of input.additionalSections ?? []) {
    if (section.heading.trim() && section.content.trim()) {
      parts.push(renderSection(section.heading, section.content));
    }
  }
  return `${parts.join('\n\n')}\n`;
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
}

/** Resolve the active model again on every invocation, then compose its prompt. */
export function resolveAndComposeModelPrompt(
  input: ResolveAndComposeModelPromptInput,
): ResolvedModelPrompt {
  const registry = input.presetRegistry ?? createDefaultPromptPresetRegistry();
  const preset = registry.resolve(input.profile, input.explicitPresetId);
  return {
    prompt: composeModelPrompt({
      commonCore: input.commonCore,
      ...(preset !== undefined ? { preset } : {}),
      ...(input.rolePrompt !== undefined ? { rolePrompt: input.rolePrompt } : {}),
      ...(input.taskPrompt !== undefined ? { taskPrompt: input.taskPrompt } : {}),
      ...(input.additionalSections !== undefined
        ? { additionalSections: input.additionalSections }
        : {}),
    }),
    presetId: preset?.id ?? null,
    usedCoreOverride: preset?.corePrompt !== undefined,
  };
}
