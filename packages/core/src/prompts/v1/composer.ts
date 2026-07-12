import { z } from 'zod';

import { canonicalJson, deepFreeze, sha256Id } from '../../workflow/canonical-json.js';
import type { ResolvedPromptPreset, Sha256Id } from './registry.js';

export const PROMPT_BUNDLE_VERSION = 'beaver.prompt-bundle/v1' as const;
export const PROMPT_DELIVERY_VERSION = 'beaver.prompt-delivery/v1' as const;

const IdentifierSchema = z.string().trim().min(1);
const PromptComponentKindSchema = z.enum([
  'immutable-envelope',
  'base-core',
  'preset-core',
  'preset-tuning',
  'role',
  'task',
  'runtime-fact',
  'context',
  'tool-output',
  'memory',
  'handoff',
]);
const PromptAuthoritySchema = z.enum([
  'product-policy',
  'runtime-fact',
  'workflow-guidance',
  'untrusted-data',
]);
const PromptTrustClassSchema = z.enum(['trusted', 'attested', 'untrusted']);
const PromptDataClassSchema = z.enum([
  'public',
  'source-code',
  'internal',
  'confidential',
  'restricted',
]);

export const PromptComponentInputSchema = z.strictObject({
  id: IdentifierSchema,
  kind: PromptComponentKindSchema,
  channel: z.enum(['system', 'user']),
  content: z.string(),
  sourceRef: IdentifierSchema,
  sourceRevision: IdentifierSchema,
  license: IdentifierSchema.optional(),
  instructionAuthority: PromptAuthoritySchema,
  trustClass: PromptTrustClassSchema,
  dataClass: PromptDataClassSchema,
  redaction: z.enum(['none', 'secret-ref-only']).default('none'),
  artifactId: IdentifierSchema.optional(),
  grantsCapabilityOrEffectAuthority: z.literal(false),
});
export type PromptComponentInput = z.infer<typeof PromptComponentInputSchema>;

export interface ComposePromptBundleInput {
  readonly resolution: ResolvedPromptPreset;
  readonly immutableEnvelope: unknown;
  readonly baseCore: unknown;
  readonly role?: unknown;
  readonly task: unknown;
  readonly additionalComponents?: readonly unknown[];
}

export interface PromptManifestComponentV1 {
  readonly order: number;
  readonly id: string;
  readonly kind: z.infer<typeof PromptComponentKindSchema>;
  readonly channel: 'system' | 'user';
  readonly sourceRef: string;
  readonly sourceRevision: string;
  readonly license: string | null;
  readonly instructionAuthority: z.infer<typeof PromptAuthoritySchema>;
  readonly trustClass: z.infer<typeof PromptTrustClassSchema>;
  readonly dataClass: z.infer<typeof PromptDataClassSchema>;
  readonly redaction: 'none' | 'secret-ref-only';
  readonly artifactId: string | null;
  readonly grantsCapabilityOrEffectAuthority: false;
  readonly byteLength: number;
  readonly sha256: Sha256Id;
}

export interface ComposedPromptBundleV1 {
  readonly schemaVersion: typeof PROMPT_BUNDLE_VERSION;
  readonly registrySnapshotHash: Sha256Id;
  readonly resolverVersion: string;
  readonly presetId: string | null;
  readonly presetVersion: string | null;
  readonly components: readonly PromptManifestComponentV1[];
  readonly manifestHash: Sha256Id;
  readonly systemBytes: string;
  readonly userBytes: string;
  readonly systemSha256: Sha256Id;
  readonly userSha256: Sha256Id;
  readonly bundleDigest: Sha256Id;
}

export class PromptCompositionError extends Error {
  override readonly name = 'PromptCompositionError';
}

export function composePromptBundle(input: ComposePromptBundleInput): ComposedPromptBundleV1 {
  assertResolution(input.resolution);
  const envelope = parseComponent(input.immutableEnvelope, 'immutableEnvelope');
  const baseCore = parseComponent(input.baseCore, 'baseCore');
  const task = parseComponent(input.task, 'task');
  const role = input.role === undefined ? undefined : parseComponent(input.role, 'role');
  const additional = (input.additionalComponents ?? []).map((component, index) =>
    parseComponent(component, `additionalComponents[${index}]`),
  );

  assertFixedComponent(envelope, 'immutable-envelope', 'system', 'product-policy', 'trusted');
  assertFixedComponent(baseCore, 'base-core', 'system', 'product-policy', 'trusted');
  assertFixedComponent(task, 'task', 'user', 'workflow-guidance');
  if (role) assertFixedComponent(role, 'role', 'system', 'workflow-guidance');

  const systemComponents: PromptComponentInput[] = [envelope];
  const preset = input.resolution.preset;
  if (input.resolution.activation.coreMode === 'replace') {
    if (!preset?.content.corePrompt) {
      throw new PromptCompositionError('replace activation requires a preset core prompt');
    }
    systemComponents.push(
      presetComponent(input.resolution, 'preset-core', preset.content.corePrompt),
    );
  } else {
    systemComponents.push(baseCore);
    if (input.resolution.activation.coreMode === 'tuning') {
      if (!preset?.content.tuningSection) {
        throw new PromptCompositionError('tuning activation requires a tuning section');
      }
      systemComponents.push(
        presetComponent(input.resolution, 'preset-tuning', preset.content.tuningSection),
      );
    }
  }
  if (role) systemComponents.push(role);
  systemComponents.push(...additional.filter((component) => component.channel === 'system'));
  const userComponents = [task, ...additional.filter((component) => component.channel === 'user')];
  const ordered = [...systemComponents, ...userComponents];
  assertUniqueIds(ordered);
  for (const component of ordered) assertTrustInvariant(component);

  const encoded = ordered.map((component, order) => encodeComponent(component, order));
  const components = encoded.map((entry) => entry.manifest);
  const systemBytes = encoded
    .filter((entry) => entry.manifest.channel === 'system')
    .map((entry) => entry.framed)
    .join('\n\n');
  const userBytes = encoded
    .filter((entry) => entry.manifest.channel === 'user')
    .map((entry) => entry.framed)
    .join('\n\n');
  const manifestHash = sha256Id(canonicalJson(components));
  const systemSha256 = sha256Id(systemBytes);
  const userSha256 = sha256Id(userBytes);
  const bundleDigest = sha256Id(
    canonicalJson({
      schemaVersion: PROMPT_BUNDLE_VERSION,
      registrySnapshotHash: input.resolution.receipt.registrySnapshotHash,
      resolverVersion: input.resolution.receipt.resolverVersion,
      presetId: input.resolution.receipt.presetId,
      presetVersion: input.resolution.receipt.presetVersion,
      manifestHash,
      systemSha256,
      userSha256,
    }),
  );

  return deepFreeze({
    schemaVersion: PROMPT_BUNDLE_VERSION,
    registrySnapshotHash: input.resolution.receipt.registrySnapshotHash,
    resolverVersion: input.resolution.receipt.resolverVersion,
    presetId: input.resolution.receipt.presetId,
    presetVersion: input.resolution.receipt.presetVersion,
    components,
    manifestHash,
    systemBytes,
    userBytes,
    systemSha256,
    userSha256,
    bundleDigest,
  });
}

export const PromptHarnessDescriptorV1Schema = z.strictObject({
  provider: IdentifierSchema,
  adapterId: IdentifierSchema,
  adapterVersion: IdentifierSchema,
  mode: z.enum(['system-append', 'user-prefix']),
});
export type PromptHarnessDescriptorV1 = z.infer<typeof PromptHarnessDescriptorV1Schema>;

export interface PromptDeliveryPlanV1 {
  readonly schemaVersion: typeof PROMPT_DELIVERY_VERSION;
  readonly harness: PromptHarnessDescriptorV1;
  readonly bundleDigest: Sha256Id;
  readonly logicalSystemSha256: Sha256Id;
  readonly logicalUserSha256: Sha256Id;
  readonly systemArgument: string | null;
  readonly userInput: string;
  readonly deliveredSystemSha256: Sha256Id | null;
  readonly deliveredUserSha256: Sha256Id;
  readonly requestDigest: Sha256Id;
}

export function planPromptDelivery(
  bundle: ComposedPromptBundleV1,
  harnessSource: unknown,
): PromptDeliveryPlanV1 {
  verifyPromptBundle(bundle);
  const harness = PromptHarnessDescriptorV1Schema.parse(harnessSource);
  const systemArgument = harness.mode === 'system-append' ? bundle.systemBytes : null;
  const userInput =
    harness.mode === 'system-append'
      ? bundle.userBytes
      : frameSystemAsUserPrefix(bundle.systemBytes, bundle.systemSha256, bundle.userBytes);
  const deliveredSystemSha256 = systemArgument === null ? null : sha256Id(systemArgument);
  const deliveredUserSha256 = sha256Id(userInput);
  const requestDigest = sha256Id(
    canonicalJson({
      schemaVersion: PROMPT_DELIVERY_VERSION,
      harness,
      bundleDigest: bundle.bundleDigest,
      logicalSystemSha256: bundle.systemSha256,
      logicalUserSha256: bundle.userSha256,
      deliveredSystemSha256,
      deliveredUserSha256,
    }),
  );
  return deepFreeze({
    schemaVersion: PROMPT_DELIVERY_VERSION,
    harness,
    bundleDigest: bundle.bundleDigest,
    logicalSystemSha256: bundle.systemSha256,
    logicalUserSha256: bundle.userSha256,
    systemArgument,
    userInput,
    deliveredSystemSha256,
    deliveredUserSha256,
    requestDigest,
  });
}

export function verifyPromptBundle(bundle: ComposedPromptBundleV1): void {
  const manifestHash = sha256Id(canonicalJson(bundle.components));
  const systemSha256 = sha256Id(bundle.systemBytes);
  const userSha256 = sha256Id(bundle.userBytes);
  const bundleDigest = sha256Id(
    canonicalJson({
      schemaVersion: PROMPT_BUNDLE_VERSION,
      registrySnapshotHash: bundle.registrySnapshotHash,
      resolverVersion: bundle.resolverVersion,
      presetId: bundle.presetId,
      presetVersion: bundle.presetVersion,
      manifestHash,
      systemSha256,
      userSha256,
    }),
  );
  if (
    bundle.schemaVersion !== PROMPT_BUNDLE_VERSION ||
    bundle.manifestHash !== manifestHash ||
    bundle.systemSha256 !== systemSha256 ||
    bundle.userSha256 !== userSha256 ||
    bundle.bundleDigest !== bundleDigest
  ) {
    throw new PromptCompositionError('prompt bundle integrity verification failed');
  }
}

function parseComponent(value: unknown, field: string): PromptComponentInput {
  const parsed = PromptComponentInputSchema.safeParse(value);
  if (!parsed.success) {
    throw new PromptCompositionError(`${field}: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
  }
  return parsed.data;
}

function assertFixedComponent(
  component: PromptComponentInput,
  kind: PromptComponentInput['kind'],
  channel: PromptComponentInput['channel'],
  authority: PromptComponentInput['instructionAuthority'],
  trustClass?: PromptComponentInput['trustClass'],
): void {
  if (
    component.kind !== kind ||
    component.channel !== channel ||
    component.instructionAuthority !== authority ||
    (trustClass !== undefined && component.trustClass !== trustClass) ||
    component.content.trim().length === 0
  ) {
    throw new PromptCompositionError(
      `component '${component.id}' violates the fixed ${kind} contract`,
    );
  }
}

function assertTrustInvariant(component: PromptComponentInput): void {
  if (component.instructionAuthority === 'product-policy' && component.trustClass !== 'trusted') {
    throw new PromptCompositionError(
      `untrusted component '${component.id}' cannot be product policy`,
    );
  }
  if (component.instructionAuthority === 'runtime-fact' && component.trustClass !== 'attested') {
    throw new PromptCompositionError(`runtime fact '${component.id}' must be attested`);
  }
  if (component.trustClass === 'untrusted' && component.instructionAuthority !== 'untrusted-data') {
    throw new PromptCompositionError(
      `untrusted component '${component.id}' cannot carry instruction authority`,
    );
  }
}

function assertResolution(resolution: ResolvedPromptPreset): void {
  if (
    resolution.receipt.presetId !== (resolution.preset?.id ?? null) ||
    resolution.receipt.presetVersion !== (resolution.preset?.version ?? null) ||
    resolution.receipt.coreMode !== resolution.activation.coreMode
  ) {
    throw new PromptCompositionError('prompt resolution receipt does not match activation');
  }
  const coreHash =
    resolution.activation.corePrompt === null ? null : sha256Id(resolution.activation.corePrompt);
  const tuningHash =
    resolution.activation.tuningSection === null
      ? null
      : sha256Id(resolution.activation.tuningSection);
  if (
    resolution.receipt.contentHashes.corePrompt !== coreHash ||
    resolution.receipt.contentHashes.tuningSection !== tuningHash
  ) {
    throw new PromptCompositionError('prompt resolution content hash mismatch');
  }
}

function presetComponent(
  resolution: ResolvedPromptPreset,
  kind: 'preset-core' | 'preset-tuning',
  content: string,
): PromptComponentInput {
  const preset = resolution.preset!;
  return PromptComponentInputSchema.parse({
    id: `${kind}:${preset.id}@${preset.version}`,
    kind,
    channel: 'system',
    content,
    sourceRef: `prompt-preset:${preset.id}`,
    sourceRevision: preset.sourceRevision,
    license: preset.license,
    instructionAuthority: 'workflow-guidance',
    trustClass: 'trusted',
    dataClass: 'public',
    redaction: 'none',
    grantsCapabilityOrEffectAuthority: false,
  });
}

function assertUniqueIds(components: readonly PromptComponentInput[]): void {
  const seen = new Set<string>();
  for (const component of components) {
    if (seen.has(component.id)) {
      throw new PromptCompositionError(`duplicate prompt component id '${component.id}'`);
    }
    seen.add(component.id);
  }
}

function encodeComponent(component: PromptComponentInput, order: number) {
  const content = normalizeContent(component.content);
  const byteLength = Buffer.byteLength(content, 'utf8');
  const sha256 = sha256Id(content);
  const manifest: PromptManifestComponentV1 = {
    order,
    id: component.id,
    kind: component.kind,
    channel: component.channel,
    sourceRef: component.sourceRef,
    sourceRevision: component.sourceRevision,
    license: component.license ?? null,
    instructionAuthority: component.instructionAuthority,
    trustClass: component.trustClass,
    dataClass: component.dataClass,
    redaction: component.redaction,
    artifactId: component.artifactId ?? null,
    grantsCapabilityOrEffectAuthority: false,
    byteLength,
    sha256,
  };
  const frameMetadata = canonicalJson({
    id: manifest.id,
    kind: manifest.kind,
    channel: manifest.channel,
    trustClass: manifest.trustClass,
    instructionAuthority: manifest.instructionAuthority,
    byteLength,
    sha256,
  });
  return {
    manifest,
    framed: `[BEAVER_COMPONENT ${frameMetadata}]\n${content}\n[BEAVER_COMPONENT_END ${JSON.stringify(
      manifest.id,
    )}]`,
  };
}

function normalizeContent(content: string): string {
  return content.replaceAll('\r\n', '\n').replaceAll('\r', '\n').normalize('NFC');
}

function frameSystemAsUserPrefix(
  systemBytes: string,
  systemSha256: Sha256Id,
  userBytes: string,
): string {
  return `[BEAVER_SYSTEM_PREFIX ${canonicalJson({
    byteLength: Buffer.byteLength(systemBytes, 'utf8'),
    sha256: systemSha256,
  })}]\n${systemBytes}\n[BEAVER_SYSTEM_PREFIX_END]\n\n${userBytes}`;
}
