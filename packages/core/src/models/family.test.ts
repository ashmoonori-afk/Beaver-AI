import { describe, expect, it } from 'vitest';

import { matchModelFamily, normalizeModelSignal } from './family.js';

describe('model family matcher', () => {
  it.each([
    ['claude-sonnet-4-6', 'claude'],
    ['anthropic/claude-opus-4.8', 'claude'],
    ['gpt-5.3-codex', 'codex'],
    ['openai/gpt-5.4', 'gpt'],
    ['google/gemini-3-pro', 'gemini'],
    ['zai/glm-5.2', 'glm'],
    ['moonshot/kimi-k2.6', 'kimi'],
    ['deepseek-v4', 'deepseek'],
    ['local/experimental-1', 'other'],
  ])('matches %s as %s', (model, family) => {
    expect(matchModelFamily(model)).toBe(family);
  });

  it('uses display name and aliases when the model id has no family signal', () => {
    expect(matchModelFamily('vendor/model-1', 'Claude Sonnet')).toBe('claude');
    expect(matchModelFamily('vendor/model-1', undefined, 'OpenAI Codex')).toBe('codex');
  });

  it('normalizes whitespace and case without changing model punctuation', () => {
    expect(normalizeModelSignal('  GPT 5.4 Preview ')).toBe('gpt-5.4-preview');
  });
});
