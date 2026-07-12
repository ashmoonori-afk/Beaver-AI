import { canonicalJson, ProviderHookPayloadValidatorRegistry, sha256Id } from '@beaver-ai/core';

export interface BundledToolGuardPayloadSchemaDescriptor {
  readonly schemaVersion: 'beaver.provider-hook-native-payload-schema/v1';
  readonly schemaId: string;
  readonly provider: 'claude-code';
  readonly hookName: 'tool-guard';
  readonly requiredFields: readonly [string, string];
  readonly additionalFields: 'provider-defined';
}

export const CLAUDE_LEGACY_TOOL_PAYLOAD_SCHEMA = Object.freeze({
  schemaVersion: 'beaver.provider-hook-native-payload-schema/v1',
  schemaId: 'claude-code.tool-guard.beaver-legacy/v1',
  provider: 'claude-code',
  hookName: 'tool-guard',
  requiredFields: ['tool', 'input'] as const,
  additionalFields: 'provider-defined',
}) satisfies BundledToolGuardPayloadSchemaDescriptor;

export const CLAUDE_NATIVE_TOOL_PAYLOAD_SCHEMA = Object.freeze({
  schemaVersion: 'beaver.provider-hook-native-payload-schema/v1',
  schemaId: 'claude-code.tool-guard.native/v1',
  provider: 'claude-code',
  hookName: 'tool-guard',
  requiredFields: ['tool_name', 'tool_input'] as const,
  additionalFields: 'provider-defined',
}) satisfies BundledToolGuardPayloadSchemaDescriptor;

export const CLAUDE_LEGACY_TOOL_PAYLOAD_SCHEMA_DIGEST = sha256Id(
  canonicalJson(CLAUDE_LEGACY_TOOL_PAYLOAD_SCHEMA),
);
export const CLAUDE_NATIVE_TOOL_PAYLOAD_SCHEMA_DIGEST = sha256Id(
  canonicalJson(CLAUDE_NATIVE_TOOL_PAYLOAD_SCHEMA),
);

/**
 * The provider invocation must pin one of these exact descriptor digests.
 * Until it does, core attestation rejects the hook as unregistered/mismatched.
 */
export function createBundledToolGuardPayloadValidatorRegistry(): ProviderHookPayloadValidatorRegistry {
  return new ProviderHookPayloadValidatorRegistry([
    {
      schemaDigest: CLAUDE_LEGACY_TOOL_PAYLOAD_SCHEMA_DIGEST,
      validate: (payload) => validateToolPayload(payload, 'tool', 'input'),
    },
    {
      schemaDigest: CLAUDE_NATIVE_TOOL_PAYLOAD_SCHEMA_DIGEST,
      validate: (payload) => validateToolPayload(payload, 'tool_name', 'tool_input'),
    },
  ]);
}

function validateToolPayload(payload: unknown, toolField: string, inputField: string): void {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('payload must be an object');
  }
  const record = payload as Record<string, unknown>;
  if (typeof record[toolField] !== 'string' || record[toolField].trim().length === 0) {
    throw new Error('tool name is required');
  }
  const input = record[inputField];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('tool input must be an object');
  }
}
