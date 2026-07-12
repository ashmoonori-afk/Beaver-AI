import { describe, expect, it } from 'vitest';

import { createDefaultPromptRegistryV1 } from './defaults.js';
import { resolvePromptPreset } from './registry.js';

function resolve(provider: string, model: string, family: string) {
  return resolvePromptPreset(createDefaultPromptRegistryV1(), {
    identity: { profileId: `${provider}/${model}`, provider, model, family },
  });
}

describe('default prompt registry v1', () => {
  it('selects exact release presets for supported Claude and Codex identities', () => {
    expect(resolve('claude-code', 'claude-sonnet-4-6', 'claude').receipt.presetId).toBe(
      'beaver-claude-sonnet-4-6',
    );
    expect(resolve('codex', 'gpt-5.6-codex', 'codex').receipt.presetId).toBe(
      'beaver-gpt-5-6-codex',
    );
  });

  it('does not overmatch adjacent versions or moving aliases', () => {
    for (const [provider, model, family] of [
      ['codex', 'gpt-5.60-codex', 'codex'],
      ['codex', 'gpt-5.6', 'gpt'],
      ['codex', 'codex', 'codex'],
      ['claude-code', 'best', 'claude'],
      ['claude-code', 'claude-opus-4-7', 'claude'],
    ]) {
      const resolved = resolve(provider!, model!, family!);
      expect(resolved.receipt.reason).toBe('fallback-base');
      expect(resolved.activation).toEqual({
        coreMode: 'base',
        corePrompt: null,
        tuningSection: null,
      });
    }
  });

  it('is deterministic and deeply immutable', () => {
    const first = createDefaultPromptRegistryV1();
    const second = createDefaultPromptRegistryV1();
    expect(first.snapshotHash).toBe(second.snapshotHash);
    expect(Object.isFrozen(first.presets)).toBe(true);
    expect(Object.isFrozen(first.rules)).toBe(true);
  });
});
