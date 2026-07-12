import { describe, expect, it } from 'vitest';

import { canonicalJson } from '@beaver-ai/core';

import {
  CLAUDE_LEGACY_TOOL_PAYLOAD_SCHEMA,
  CLAUDE_LEGACY_TOOL_PAYLOAD_SCHEMA_DIGEST,
  CLAUDE_NATIVE_TOOL_PAYLOAD_SCHEMA,
  CLAUDE_NATIVE_TOOL_PAYLOAD_SCHEMA_DIGEST,
  createBundledToolGuardPayloadValidatorRegistry,
} from './tool-guard-schemas.js';

describe('bundled provider hook payload schemas', () => {
  it('pins exact canonical descriptors and their stable digests', () => {
    expect(canonicalJson(CLAUDE_LEGACY_TOOL_PAYLOAD_SCHEMA)).toBe(
      '{"additionalFields":"provider-defined","hookName":"tool-guard","provider":"claude-code","requiredFields":["tool","input"],"schemaId":"claude-code.tool-guard.beaver-legacy/v1","schemaVersion":"beaver.provider-hook-native-payload-schema/v1"}',
    );
    expect(CLAUDE_LEGACY_TOOL_PAYLOAD_SCHEMA_DIGEST).toBe(
      'sha256:60c893a9b8179f25019902abf5e927239887ecd0650a50d211da9d0e8b081ba6',
    );
    expect(canonicalJson(CLAUDE_NATIVE_TOOL_PAYLOAD_SCHEMA)).toBe(
      '{"additionalFields":"provider-defined","hookName":"tool-guard","provider":"claude-code","requiredFields":["tool_name","tool_input"],"schemaId":"claude-code.tool-guard.native/v1","schemaVersion":"beaver.provider-hook-native-payload-schema/v1"}',
    );
    expect(CLAUDE_NATIVE_TOOL_PAYLOAD_SCHEMA_DIGEST).toBe(
      'sha256:27355c9fadaad584ef1972b228c5a1eb2e8483bbd22add25758cec5fe71b036a',
    );
  });

  it('accepts only the exact required native field shape for each digest', () => {
    const registry = createBundledToolGuardPayloadValidatorRegistry();
    expect(() =>
      registry.validate(CLAUDE_LEGACY_TOOL_PAYLOAD_SCHEMA_DIGEST, {
        tool: 'shell',
        input: { command: 'git status' },
      }),
    ).not.toThrow();
    expect(() =>
      registry.validate(CLAUDE_NATIVE_TOOL_PAYLOAD_SCHEMA_DIGEST, {
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
      }),
    ).not.toThrow();
    expect(() =>
      registry.validate(CLAUDE_NATIVE_TOOL_PAYLOAD_SCHEMA_DIGEST, {
        tool: 'shell',
        input: { command: 'git status' },
      }),
    ).toThrow(/HOOK_NATIVE_PAYLOAD_INVALID/);
  });
});
