import type { ModelFamily } from './schema.js';

interface FamilyMatcher {
  family: Exclude<ModelFamily, 'other'>;
  patterns: readonly RegExp[];
}

/** Specific families precede broad ones (for example gpt-5.3-codex -> codex). */
const FAMILY_MATCHERS: readonly FamilyMatcher[] = [
  { family: 'codex', patterns: [/(?:^|[/@._:-])codex(?:$|[/@._:-])/i] },
  { family: 'claude', patterns: [/(?:claude|sonnet|opus|haiku)/i] },
  { family: 'gemini', patterns: [/(?:gemini|gemma)/i] },
  { family: 'glm', patterns: [/(?:^|[/@._:-])glm(?:$|[/@._:-])/i] },
  { family: 'kimi', patterns: [/(?:kimi|moonshot)/i] },
  { family: 'deepseek', patterns: [/(?:deepseek)/i] },
  { family: 'gpt', patterns: [/(?:^|[/@._:-])gpt(?:$|[/@._:-])/i] },
];

export function normalizeModelSignal(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '-');
}

/** Infer a prompt family from model id, display name, and optional aliases. */
export function matchModelFamily(...signals: Array<string | undefined>): ModelFamily {
  const normalized = signals
    .filter((signal): signal is string => signal !== undefined && signal.trim().length > 0)
    .map(normalizeModelSignal);

  for (const matcher of FAMILY_MATCHERS) {
    if (normalized.some((signal) => matcher.patterns.some((pattern) => pattern.test(signal)))) {
      return matcher.family;
    }
  }
  return 'other';
}
