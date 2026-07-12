import { z } from 'zod';

import { canonicalJson, deepFreeze, sha256Id } from '../workflow/canonical-json.js';
import type { Db } from '../workspace/db.js';

import { type AttemptLease, withAttemptLeaseFence } from './lease.js';

export const INVOCATION_SNAPSHOT_SCHEMA_VERSION = 'beaver.invocation-snapshot/v1' as const;
export const ROUTE_MANIFEST_SCHEMA_VERSION = 'beaver.route-manifest/v1' as const;
export const PROMPT_MANIFEST_SCHEMA_VERSION = 'beaver.prompt-manifest/v1' as const;
export const CONTEXT_MANIFEST_SCHEMA_VERSION = 'beaver.context-manifest/v1' as const;
export const HARNESS_MANIFEST_SCHEMA_VERSION = 'beaver.harness-manifest/v1' as const;

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,254}$/;
const ENCRYPTED_ARTIFACT_PATTERN =
  /^enc\+[a-z0-9.-]+:\/\/sha256\/[a-f0-9]{64}(?:#[A-Za-z0-9._~:/?&=+%-]+)?$/;

const Sha256Schema = z.string().regex(SHA256_PATTERN);
const ReferenceSchema = z.string().regex(REFERENCE_PATTERN);
const EncryptedArtifactRefSchema = z.string().regex(ENCRYPTED_ARTIFACT_PATTERN);
const NonNegativeByteLengthSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const InvocationRouteManifestSchema = z.strictObject({
  schemaVersion: z.literal(ROUTE_MANIFEST_SCHEMA_VERSION),
  routeSetId: ReferenceSchema,
  routerId: ReferenceSchema,
  routerVersion: ReferenceSchema,
  catalogSnapshotDigest: Sha256Schema,
  policySnapshotHash: Sha256Schema,
  selected: z.strictObject({
    provider: ReferenceSchema,
    model: ReferenceSchema,
    profileId: ReferenceSchema,
  }),
});
export type InvocationRouteManifest = z.infer<typeof InvocationRouteManifestSchema>;

const PromptComponentSchema = z.strictObject({
  position: z.number().int().nonnegative(),
  componentId: ReferenceSchema,
  componentDigest: Sha256Schema,
  artifactRef: EncryptedArtifactRefSchema,
});

export const InvocationPromptManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(PROMPT_MANIFEST_SCHEMA_VERSION),
    composerId: ReferenceSchema,
    composerVersion: ReferenceSchema,
    presetId: ReferenceSchema.nullable(),
    presetVersion: ReferenceSchema.nullable(),
    profileId: ReferenceSchema,
    registryDigest: Sha256Schema,
    bundleDigest: Sha256Schema,
    deliveryDigest: Sha256Schema,
    components: z.array(PromptComponentSchema).max(1_024),
  })
  .superRefine((manifest, context) => {
    validateOrderedEntries(
      manifest.components,
      (entry) => entry.position,
      (entry) => entry.componentId,
      context,
    );
  });
export type InvocationPromptManifest = z.infer<typeof InvocationPromptManifestSchema>;

const ContextEntrySchema = z.strictObject({
  position: z.number().int().nonnegative(),
  sourceKind: z.enum(['workflow-input', 'node-output', 'workspace', 'artifact', 'tool-fact']),
  sourceId: ReferenceSchema,
  trust: z.enum(['trusted-instruction', 'untrusted-data']),
  contentDigest: Sha256Schema,
  artifactRef: EncryptedArtifactRefSchema,
  byteLength: NonNegativeByteLengthSchema,
});

export const InvocationContextManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(CONTEXT_MANIFEST_SCHEMA_VERSION),
    manifestId: ReferenceSchema,
    entries: z.array(ContextEntrySchema).max(10_000),
    totalByteLength: NonNegativeByteLengthSchema,
  })
  .superRefine((manifest, context) => {
    validateOrderedEntries(
      manifest.entries,
      (entry) => entry.position,
      (entry) => `${entry.sourceKind}:${entry.sourceId}`,
      context,
    );
    const total = manifest.entries.reduce((sum, entry) => sum + entry.byteLength, 0);
    if (!Number.isSafeInteger(total) || total !== manifest.totalByteLength) {
      context.addIssue({
        code: 'custom',
        path: ['totalByteLength'],
        message: 'totalByteLength must equal the sum of entry byteLength values',
      });
    }
  });
export type InvocationContextManifest = z.infer<typeof InvocationContextManifestSchema>;

export const InvocationHarnessManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(HARNESS_MANIFEST_SCHEMA_VERSION),
    harnessId: ReferenceSchema,
    harnessVersion: ReferenceSchema,
    adapterId: ReferenceSchema,
    adapterVersion: ReferenceSchema,
    toolManifestDigest: Sha256Schema,
    sandboxPolicyDigest: Sha256Schema,
    /** Exact provider-hook manifests this invocation may activate. */
    hookManifestDigests: z.array(Sha256Schema).max(64).optional(),
    capabilityLease: z.strictObject({
      id: ReferenceSchema,
      generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    }),
  })
  .superRefine((manifest, context) => {
    const hookManifestDigests = manifest.hookManifestDigests ?? [];
    const sorted = [...hookManifestDigests].sort();
    if (
      new Set(hookManifestDigests).size !== hookManifestDigests.length ||
      sorted.some((digest, index) => digest !== hookManifestDigests[index])
    ) {
      context.addIssue({
        code: 'custom',
        path: ['hookManifestDigests'],
        message: 'hook manifest digests must be unique and lexically sorted',
      });
    }
  });
export type InvocationHarnessManifest = z.infer<typeof InvocationHarnessManifestSchema>;

export const InvocationPromptBodyRefSchema = z.strictObject({
  digest: Sha256Schema,
  artifactRef: EncryptedArtifactRefSchema,
});
export type InvocationPromptBodyRef = z.infer<typeof InvocationPromptBodyRefSchema>;

const CanonicalInvocationSnapshotSchema = z.strictObject({
  schemaVersion: z.literal(INVOCATION_SNAPSHOT_SCHEMA_VERSION),
  identity: z.strictObject({
    attemptId: ReferenceSchema,
    attemptIdempotencyKey: ReferenceSchema,
    invocationOrdinal: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }),
  request: z.strictObject({
    requestedProvider: ReferenceSchema,
    requestedModel: ReferenceSchema,
    requestedProfileId: ReferenceSchema,
    routeSetId: ReferenceSchema,
  }),
  route: z.strictObject({
    digest: Sha256Schema,
    manifest: InvocationRouteManifestSchema,
  }),
  prompt: z.strictObject({
    digest: Sha256Schema,
    manifest: InvocationPromptManifestSchema,
  }),
  context: z.strictObject({
    digest: Sha256Schema,
    manifest: InvocationContextManifestSchema,
  }),
  harness: z.strictObject({
    digest: Sha256Schema,
    manifest: InvocationHarnessManifestSchema,
  }),
  policySnapshotHash: Sha256Schema,
  systemPrompt: InvocationPromptBodyRefSchema,
  userPrompt: InvocationPromptBodyRefSchema,
});

export const INVOCATION_CONTRACT_ERROR_CODES = [
  'INVOCATION_INVALID_INPUT',
  'INVOCATION_AMBIENT_TRANSACTION',
  'INVOCATION_NOT_FOUND',
  'INVOCATION_IDENTITY_COLLISION',
  'INVOCATION_DIGEST_COLLISION',
  'INVOCATION_SNAPSHOT_MISSING',
  'INVOCATION_SNAPSHOT_TAMPERED',
  'INVOCATION_START_REJECTED',
] as const;
export type InvocationContractErrorCode = (typeof INVOCATION_CONTRACT_ERROR_CODES)[number];

export class InvocationContractError extends Error {
  override readonly name = 'InvocationContractError';

  constructor(
    readonly code: InvocationContractErrorCode,
    readonly invocationId: string,
    readonly reason: string,
  ) {
    super(`invocation contract rejected: ${code} ${invocationId}`);
  }
}

export interface PrepareProviderInvocationInput {
  readonly lease: AttemptLease;
  readonly now: string;
  readonly ordinal: number;
  readonly requestedProvider: string;
  readonly requestedModel: string;
  readonly requestedProfileId: string;
  readonly policySnapshotHash: string;
  readonly routeManifest: unknown;
  readonly promptManifest: unknown;
  readonly contextManifest: unknown;
  readonly harnessManifest: unknown;
  readonly systemPrompt: unknown;
  readonly userPrompt: unknown;
  /** Deterministic crash boundary used by durability tests. */
  readonly afterInvocationInsertBeforeSnapshot?: (invocationId: string) => void;
}

export interface StartProviderInvocationInput {
  readonly lease: AttemptLease;
  readonly invocationId: string;
  readonly now: string;
  readonly providerRequestId?: string;
  readonly providerSessionId?: string;
  readonly providerProcessId?: number;
  readonly providerProcessRef?: string;
  /** Runner-owned provider session deadline; required before issuing a hook session. */
  readonly providerSessionExpiresAt?: string;
}

export interface ProviderInvocationIdentity {
  readonly invocationId: string;
  readonly snapshotId: string;
}

export interface PreparedProviderInvocation extends ProviderInvocationIdentity {
  readonly runId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly ordinal: number;
  readonly status: ProviderInvocationStatus;
  readonly requestedProvider: string;
  readonly requestedModel: string;
  readonly requestedProfileId: string;
  readonly routeSetId: string;
  readonly requestDigest: string;
  readonly snapshotDigest: string;
  readonly canonicalSnapshotJson: string;
  readonly preparedAt: string;
  readonly startedAt: string | null;
  readonly replayed: boolean;
}

export interface VerifiedProviderInvocation extends Omit<PreparedProviderInvocation, 'replayed'> {
  readonly verified: true;
}

export type ProviderInvocationStatus =
  | 'PREPARED'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | 'UNCERTAIN';

interface AttemptIdentityRow {
  readonly attempt_id: string;
  readonly attempt_idempotency_key: string;
  readonly node_run_id: string;
  readonly run_id: string;
}

interface ProviderInvocationRow {
  readonly id: string;
  readonly run_id: string;
  readonly node_run_id: string;
  readonly attempt_id: string;
  readonly ordinal: number;
  readonly status: ProviderInvocationStatus;
  readonly requested_provider: string;
  readonly requested_model: string;
  readonly requested_profile_id: string;
  readonly route_set_id: string | null;
  readonly request_digest: string;
  readonly prepared_at: string;
  readonly started_at: string | null;
  readonly provider_request_id: string | null;
  readonly provider_session_id: string | null;
  readonly provider_process_id: number | null;
  readonly provider_process_ref: string | null;
  readonly provider_session_expires_at: string | null;
}

interface InvocationSnapshotRow {
  readonly id: string;
  readonly invocation_id: string;
  readonly schema_version: string;
  readonly route_manifest_json: string;
  readonly route_digest: string;
  readonly prompt_manifest_json: string;
  readonly prompt_digest: string;
  readonly context_manifest_json: string;
  readonly context_digest: string;
  readonly harness_manifest_json: string;
  readonly harness_digest: string;
  readonly policy_snapshot_hash: string;
  readonly system_prompt_digest: string;
  readonly user_prompt_digest: string;
  readonly system_body_ref: string;
  readonly user_body_ref: string;
  readonly canonical_snapshot_json: string;
  readonly snapshot_digest: string;
  readonly created_at: string;
}

interface NormalizedSnapshotInput {
  readonly requestedProvider: string;
  readonly requestedModel: string;
  readonly requestedProfileId: string;
  readonly policySnapshotHash: string;
  readonly routeManifest: InvocationRouteManifest;
  readonly promptManifest: InvocationPromptManifest;
  readonly contextManifest: InvocationContextManifest;
  readonly harnessManifest: InvocationHarnessManifest;
  readonly systemPrompt: InvocationPromptBodyRef;
  readonly userPrompt: InvocationPromptBodyRef;
}

interface DerivedSnapshot {
  readonly identity: ProviderInvocationIdentity;
  readonly routeManifestJson: string;
  readonly routeDigest: string;
  readonly promptManifestJson: string;
  readonly promptDigest: string;
  readonly contextManifestJson: string;
  readonly contextDigest: string;
  readonly harnessManifestJson: string;
  readonly harnessDigest: string;
  readonly canonicalSnapshotJson: string;
  readonly snapshotDigest: string;
  readonly requestDigest: string;
  readonly routeSetId: string;
}

/**
 * Deterministic invocation identity for one attempt idempotency domain and
 * provider-call ordinal. No provider/model fact participates in the identity,
 * so a replay with changed request bytes collides and fails closed.
 */
export function deriveProviderInvocationIdentity(
  attemptIdempotencyKey: string,
  ordinal: number,
): ProviderInvocationIdentity {
  const key = parseReference(attemptIdempotencyKey, 'attemptIdempotencyKey');
  const normalizedOrdinal = parseOrdinal(ordinal);
  const invocationHash = sha256Id(
    `beaver.provider-invocation-identity/v1\0${canonicalJson({
      attemptIdempotencyKey: key,
      ordinal: normalizedOrdinal,
    })}`,
  );
  const invocationId = `invocation:${invocationHash}`;
  const snapshotHash = sha256Id(`beaver.invocation-snapshot-identity/v1\0${invocationId}`);
  return Object.freeze({
    invocationId,
    snapshotId: `snapshot:${snapshotHash}`,
  });
}

/**
 * Atomically insert the provider invocation in PREPARED state and its exact,
 * immutable request snapshot under the current attempt owner/epoch fence.
 * Replaying the same attempt idempotency key and ordinal reads the committed
 * pair; changing any pinned request fact fails closed.
 */
export function prepareProviderInvocation(
  db: Db,
  input: PrepareProviderInvocationInput,
): PreparedProviderInvocation {
  assertAutocommit(db, input.lease.attemptId);
  const now = parseTimestamp(input.now, input.lease.attemptId);
  const ordinal = parseOrdinal(input.ordinal);
  const normalized = normalizeSnapshotInput(input);

  return withAttemptLeaseFence(db, { lease: input.lease, now }, (transaction) => {
    const attempt = readAttemptIdentity(transaction, input.lease.attemptId);
    if (!attempt || attempt.run_id !== input.lease.runId) {
      throw contractError(
        'INVOCATION_IDENTITY_COLLISION',
        input.lease.attemptId,
        'attempt identity no longer matches its fenced run',
      );
    }
    const derived = deriveSnapshot(attempt, ordinal, normalized);
    const bySlot = readInvocationBySlot(transaction, attempt.attempt_id, ordinal);
    const byIdentity = readInvocation(transaction, derived.identity.invocationId);

    if (bySlot || byIdentity) {
      const existing = convergeExistingInvocation(
        bySlot,
        byIdentity,
        attempt,
        ordinal,
        derived,
        normalized,
      );
      const verified = verifyInvocationSnapshot(transaction, existing.id);
      return preparedFromVerified(verified, true);
    }

    transaction
      .prepare(
        `INSERT INTO provider_invocations
          (id, run_id, node_run_id, attempt_id, ordinal, status,
           requested_provider, requested_model, requested_profile_id,
           route_set_id, request_digest, prepared_at)
         VALUES (?, ?, ?, ?, ?, 'PREPARED', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        derived.identity.invocationId,
        attempt.run_id,
        attempt.node_run_id,
        attempt.attempt_id,
        ordinal,
        normalized.requestedProvider,
        normalized.requestedModel,
        normalized.requestedProfileId,
        derived.routeSetId,
        derived.requestDigest,
        now,
      );

    input.afterInvocationInsertBeforeSnapshot?.(derived.identity.invocationId);

    transaction
      .prepare(
        `INSERT INTO invocation_snapshots
          (id, invocation_id, schema_version,
           route_manifest_json, route_digest,
           prompt_manifest_json, prompt_digest,
           context_manifest_json, context_digest,
           harness_manifest_json, harness_digest,
           policy_snapshot_hash, system_prompt_digest, user_prompt_digest,
           system_body_ref, user_body_ref,
           canonical_snapshot_json, snapshot_digest, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        derived.identity.snapshotId,
        derived.identity.invocationId,
        INVOCATION_SNAPSHOT_SCHEMA_VERSION,
        derived.routeManifestJson,
        derived.routeDigest,
        derived.promptManifestJson,
        derived.promptDigest,
        derived.contextManifestJson,
        derived.contextDigest,
        derived.harnessManifestJson,
        derived.harnessDigest,
        normalized.policySnapshotHash,
        normalized.systemPrompt.digest,
        normalized.userPrompt.digest,
        normalized.systemPrompt.artifactRef,
        normalized.userPrompt.artifactRef,
        derived.canonicalSnapshotJson,
        derived.snapshotDigest,
        now,
      );

    return preparedFromVerified(
      verifyInvocationSnapshot(transaction, derived.identity.invocationId),
      false,
    );
  });
}

/** Recompute every stored manifest, snapshot, and request hash. */
export function verifyInvocationSnapshot(db: Db, invocationId: string): VerifiedProviderInvocation {
  const id = parseReference(invocationId, 'invocationId');
  const invocation = readInvocation(db, id);
  if (!invocation) {
    throw contractError('INVOCATION_NOT_FOUND', id, 'provider invocation does not exist');
  }
  const snapshot = readSnapshot(db, id);
  if (!snapshot) {
    throw contractError(
      'INVOCATION_SNAPSHOT_MISSING',
      id,
      'provider invocation has no committed immutable snapshot',
    );
  }
  const attempt = readAttemptIdentity(db, invocation.attempt_id);
  if (!attempt) {
    throw tampered(id, 'attempt identity is missing');
  }
  if (
    invocation.run_id !== attempt.run_id ||
    invocation.node_run_id !== attempt.node_run_id ||
    snapshot.invocation_id !== invocation.id
  ) {
    throw tampered(id, 'invocation, attempt, and snapshot identities do not agree');
  }
  if (snapshot.schema_version !== INVOCATION_SNAPSHOT_SCHEMA_VERSION) {
    throw tampered(id, 'snapshot schema version is unsupported');
  }

  const routeManifest = parseStoredManifest(
    id,
    'route',
    snapshot.route_manifest_json,
    InvocationRouteManifestSchema,
  );
  const promptManifest = parseStoredManifest(
    id,
    'prompt',
    snapshot.prompt_manifest_json,
    InvocationPromptManifestSchema,
  );
  const contextManifest = parseStoredManifest(
    id,
    'context',
    snapshot.context_manifest_json,
    InvocationContextManifestSchema,
  );
  const harnessManifest = parseStoredManifest(
    id,
    'harness',
    snapshot.harness_manifest_json,
    InvocationHarnessManifestSchema,
  );
  const systemPrompt = parseStoredBodyRef(
    id,
    snapshot.system_prompt_digest,
    snapshot.system_body_ref,
  );
  const userPrompt = parseStoredBodyRef(id, snapshot.user_prompt_digest, snapshot.user_body_ref);
  const normalized = normalizeSnapshotInput({
    requestedProvider: invocation.requested_provider,
    requestedModel: invocation.requested_model,
    requestedProfileId: invocation.requested_profile_id,
    policySnapshotHash: snapshot.policy_snapshot_hash,
    routeManifest,
    promptManifest,
    contextManifest,
    harnessManifest,
    systemPrompt,
    userPrompt,
  });
  const derived = deriveSnapshot(attempt, invocation.ordinal, normalized);

  assertStoredEqual(id, 'invocation identity', derived.identity.invocationId, invocation.id);
  assertStoredEqual(id, 'snapshot identity', derived.identity.snapshotId, snapshot.id);
  assertStoredEqual(id, 'route set', derived.routeSetId, invocation.route_set_id);
  assertStoredEqual(id, 'route manifest', derived.routeManifestJson, snapshot.route_manifest_json);
  assertStoredEqual(id, 'route digest', derived.routeDigest, snapshot.route_digest);
  assertStoredEqual(
    id,
    'prompt manifest',
    derived.promptManifestJson,
    snapshot.prompt_manifest_json,
  );
  assertStoredEqual(id, 'prompt digest', derived.promptDigest, snapshot.prompt_digest);
  assertStoredEqual(
    id,
    'context manifest',
    derived.contextManifestJson,
    snapshot.context_manifest_json,
  );
  assertStoredEqual(id, 'context digest', derived.contextDigest, snapshot.context_digest);
  assertStoredEqual(
    id,
    'harness manifest',
    derived.harnessManifestJson,
    snapshot.harness_manifest_json,
  );
  assertStoredEqual(id, 'harness digest', derived.harnessDigest, snapshot.harness_digest);
  assertStoredEqual(
    id,
    'canonical snapshot',
    derived.canonicalSnapshotJson,
    snapshot.canonical_snapshot_json,
  );
  assertStoredEqual(id, 'snapshot digest', derived.snapshotDigest, snapshot.snapshot_digest);
  assertStoredEqual(id, 'request digest', derived.requestDigest, invocation.request_digest);

  const parsedCanonical = parseStoredManifest(
    id,
    'canonical snapshot',
    snapshot.canonical_snapshot_json,
    CanonicalInvocationSnapshotSchema,
  );
  assertStoredEqual(
    id,
    'canonical snapshot encoding',
    canonicalJson(parsedCanonical),
    snapshot.canonical_snapshot_json,
  );

  return deepFreeze({
    invocationId: invocation.id,
    snapshotId: snapshot.id,
    runId: invocation.run_id,
    nodeRunId: invocation.node_run_id,
    attemptId: invocation.attempt_id,
    ordinal: invocation.ordinal,
    status: invocation.status,
    requestedProvider: invocation.requested_provider,
    requestedModel: invocation.requested_model,
    requestedProfileId: invocation.requested_profile_id,
    routeSetId: derived.routeSetId,
    requestDigest: invocation.request_digest,
    snapshotDigest: snapshot.snapshot_digest,
    canonicalSnapshotJson: snapshot.canonical_snapshot_json,
    preparedAt: invocation.prepared_at,
    startedAt: invocation.started_at,
    verified: true as const,
  });
}

/**
 * Commit the PREPARED -> RUNNING transition only after a previously committed
 * snapshot has been fully verified. Call the provider only after this function
 * returns; ambient transactions are rejected so return implies durable commit.
 */
export function commitProviderInvocationStart(
  db: Db,
  input: StartProviderInvocationInput,
): VerifiedProviderInvocation {
  assertAutocommit(db, input.invocationId);
  const invocationId = parseReference(input.invocationId, 'invocationId');
  const now = parseTimestamp(input.now, invocationId);
  const providerRequestId = parseOptionalReference(input.providerRequestId, 'providerRequestId');
  const providerSessionId = parseOptionalReference(input.providerSessionId, 'providerSessionId');
  const providerProcessRef = parseOptionalReference(input.providerProcessRef, 'providerProcessRef');
  const providerProcessId = parseOptionalProcessId(input.providerProcessId, invocationId);
  const providerSessionExpiresAt = parseOptionalSessionDeadline(
    input.providerSessionExpiresAt,
    now,
    input.lease.expiresAt,
    invocationId,
  );
  if (
    providerSessionExpiresAt !== null &&
    (providerSessionId === null || providerProcessId === null || providerProcessRef === null)
  ) {
    throw contractError(
      'INVOCATION_INVALID_INPUT',
      invocationId,
      'provider session deadline requires session, PID, and process start identity',
    );
  }

  return withAttemptLeaseFence(db, { lease: input.lease, now }, (transaction) => {
    const verified = verifyInvocationSnapshot(transaction, invocationId);
    if (verified.attemptId !== input.lease.attemptId) {
      throw contractError(
        'INVOCATION_IDENTITY_COLLISION',
        invocationId,
        'invocation is not owned by the fenced attempt',
      );
    }
    if (verified.status !== 'PREPARED') {
      throw contractError(
        'INVOCATION_START_REJECTED',
        invocationId,
        `expected PREPARED but found ${verified.status}`,
      );
    }
    const result = transaction
      .prepare(
        `UPDATE provider_invocations
         SET status = 'RUNNING', started_at = ?, provider_request_id = ?,
             provider_session_id = ?, provider_process_id = ?, provider_process_ref = ?,
             provider_session_expires_at = ?
         WHERE id = ? AND attempt_id = ? AND status = 'PREPARED'
         RETURNING id`,
      )
      .get(
        now,
        providerRequestId,
        providerSessionId,
        providerProcessId,
        providerProcessRef,
        providerSessionExpiresAt,
        invocationId,
        input.lease.attemptId,
      );
    if (!result) {
      throw contractError(
        'INVOCATION_START_REJECTED',
        invocationId,
        'PREPARED transition lost its compare-and-swap',
      );
    }
    return verifyInvocationSnapshot(transaction, invocationId);
  });
}

function parseOptionalSessionDeadline(
  value: unknown,
  startedAt: string,
  attemptExpiresAt: string,
  invocationId: string,
): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string') {
    throw contractError(
      'INVOCATION_INVALID_INPUT',
      invocationId,
      'provider session deadline must be a canonical ISO-8601 timestamp',
    );
  }
  const deadline = parseTimestamp(value, invocationId);
  const attemptDeadline = parseTimestamp(attemptExpiresAt, invocationId);
  if (deadline <= startedAt || deadline > attemptDeadline) {
    throw contractError(
      'INVOCATION_INVALID_INPUT',
      invocationId,
      'provider session deadline must be after start and no later than the attempt lease',
    );
  }
  return deadline;
}

function normalizeSnapshotInput(input: {
  readonly requestedProvider: unknown;
  readonly requestedModel: unknown;
  readonly requestedProfileId: unknown;
  readonly policySnapshotHash: unknown;
  readonly routeManifest: unknown;
  readonly promptManifest: unknown;
  readonly contextManifest: unknown;
  readonly harnessManifest: unknown;
  readonly systemPrompt: unknown;
  readonly userPrompt: unknown;
}): NormalizedSnapshotInput {
  try {
    const normalized = {
      requestedProvider: ReferenceSchema.parse(input.requestedProvider),
      requestedModel: ReferenceSchema.parse(input.requestedModel),
      requestedProfileId: ReferenceSchema.parse(input.requestedProfileId),
      policySnapshotHash: Sha256Schema.parse(input.policySnapshotHash),
      routeManifest: InvocationRouteManifestSchema.parse(input.routeManifest),
      promptManifest: InvocationPromptManifestSchema.parse(input.promptManifest),
      contextManifest: InvocationContextManifestSchema.parse(input.contextManifest),
      harnessManifest: InvocationHarnessManifestSchema.parse(input.harnessManifest),
      systemPrompt: InvocationPromptBodyRefSchema.parse(input.systemPrompt),
      userPrompt: InvocationPromptBodyRefSchema.parse(input.userPrompt),
    };
    if (
      normalized.routeManifest.selected.provider !== normalized.requestedProvider ||
      normalized.routeManifest.selected.model !== normalized.requestedModel ||
      normalized.routeManifest.selected.profileId !== normalized.requestedProfileId
    ) {
      throw new Error('route selection must equal the requested provider/model/profile');
    }
    if (normalized.promptManifest.profileId !== normalized.requestedProfileId) {
      throw new Error('prompt profile must equal the requested profile');
    }
    if (normalized.routeManifest.policySnapshotHash !== normalized.policySnapshotHash) {
      throw new Error('route policy snapshot must equal the invocation policy snapshot');
    }
    return deepFreeze(normalized);
  } catch (error) {
    throw contractError(
      'INVOCATION_INVALID_INPUT',
      'unbound',
      error instanceof Error ? error.message : 'snapshot input is invalid',
    );
  }
}

function deriveSnapshot(
  attempt: AttemptIdentityRow,
  ordinal: number,
  input: NormalizedSnapshotInput,
): DerivedSnapshot {
  const identity = deriveProviderInvocationIdentity(attempt.attempt_idempotency_key, ordinal);
  const routeManifestJson = canonicalJson(input.routeManifest);
  const promptManifestJson = canonicalJson(input.promptManifest);
  const contextManifestJson = canonicalJson(input.contextManifest);
  const harnessManifestJson = canonicalJson(input.harnessManifest);
  const routeDigest = manifestDigest(ROUTE_MANIFEST_SCHEMA_VERSION, routeManifestJson);
  const promptDigest = manifestDigest(PROMPT_MANIFEST_SCHEMA_VERSION, promptManifestJson);
  const contextDigest = manifestDigest(CONTEXT_MANIFEST_SCHEMA_VERSION, contextManifestJson);
  const harnessDigest = manifestDigest(HARNESS_MANIFEST_SCHEMA_VERSION, harnessManifestJson);
  const snapshot = {
    schemaVersion: INVOCATION_SNAPSHOT_SCHEMA_VERSION,
    identity: {
      attemptId: attempt.attempt_id,
      attemptIdempotencyKey: attempt.attempt_idempotency_key,
      invocationOrdinal: ordinal,
    },
    request: {
      requestedProvider: input.requestedProvider,
      requestedModel: input.requestedModel,
      requestedProfileId: input.requestedProfileId,
      routeSetId: input.routeManifest.routeSetId,
    },
    route: { digest: routeDigest, manifest: input.routeManifest },
    prompt: { digest: promptDigest, manifest: input.promptManifest },
    context: { digest: contextDigest, manifest: input.contextManifest },
    harness: { digest: harnessDigest, manifest: input.harnessManifest },
    policySnapshotHash: input.policySnapshotHash,
    systemPrompt: input.systemPrompt,
    userPrompt: input.userPrompt,
  };
  CanonicalInvocationSnapshotSchema.parse(snapshot);
  const canonicalSnapshotJson = canonicalJson(snapshot);
  return deepFreeze({
    identity,
    routeManifestJson,
    routeDigest,
    promptManifestJson,
    promptDigest,
    contextManifestJson,
    contextDigest,
    harnessManifestJson,
    harnessDigest,
    canonicalSnapshotJson,
    snapshotDigest: sha256Id(`${INVOCATION_SNAPSHOT_SCHEMA_VERSION}\0${canonicalSnapshotJson}`),
    requestDigest: sha256Id(`beaver.provider-request/v1\0${canonicalSnapshotJson}`),
    routeSetId: input.routeManifest.routeSetId,
  });
}

function convergeExistingInvocation(
  bySlot: ProviderInvocationRow | undefined,
  byIdentity: ProviderInvocationRow | undefined,
  attempt: AttemptIdentityRow,
  ordinal: number,
  derived: DerivedSnapshot,
  input: NormalizedSnapshotInput,
): ProviderInvocationRow {
  if (bySlot && byIdentity && bySlot.id !== byIdentity.id) {
    throw contractError(
      'INVOCATION_IDENTITY_COLLISION',
      derived.identity.invocationId,
      'idempotency slot and deterministic identity resolve to different rows',
    );
  }
  const existing = bySlot ?? byIdentity;
  if (!existing) {
    throw contractError(
      'INVOCATION_IDENTITY_COLLISION',
      derived.identity.invocationId,
      'existing invocation vanished during convergence',
    );
  }
  if (
    existing.id !== derived.identity.invocationId ||
    existing.run_id !== attempt.run_id ||
    existing.node_run_id !== attempt.node_run_id ||
    existing.attempt_id !== attempt.attempt_id ||
    existing.ordinal !== ordinal
  ) {
    throw contractError(
      'INVOCATION_IDENTITY_COLLISION',
      derived.identity.invocationId,
      'deterministic invocation identity is bound to a different attempt or ordinal',
    );
  }
  if (
    existing.request_digest !== derived.requestDigest ||
    existing.requested_provider !== input.requestedProvider ||
    existing.requested_model !== input.requestedModel ||
    existing.requested_profile_id !== input.requestedProfileId ||
    existing.route_set_id !== derived.routeSetId
  ) {
    throw contractError(
      'INVOCATION_DIGEST_COLLISION',
      existing.id,
      'idempotency replay changed an exact request fact',
    );
  }
  return existing;
}

function preparedFromVerified(
  verified: VerifiedProviderInvocation,
  replayed: boolean,
): PreparedProviderInvocation {
  const { verified: _verified, ...value } = verified;
  return deepFreeze({ ...value, replayed });
}

function readAttemptIdentity(db: Db, attemptId: string): AttemptIdentityRow | undefined {
  return db
    .prepare(
      `SELECT attempt.id AS attempt_id,
              attempt.idempotency_key AS attempt_idempotency_key,
              node.id AS node_run_id, node.run_id AS run_id
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE attempt.id = ?`,
    )
    .get(attemptId) as AttemptIdentityRow | undefined;
}

function readInvocation(db: Db, invocationId: string): ProviderInvocationRow | undefined {
  return db
    .prepare(
      `SELECT id, run_id, node_run_id, attempt_id, ordinal, status,
              requested_provider, requested_model, requested_profile_id,
              route_set_id, request_digest, prepared_at, started_at,
              provider_request_id, provider_session_id, provider_process_id,
              provider_process_ref, provider_session_expires_at
       FROM provider_invocations WHERE id = ?`,
    )
    .get(invocationId) as ProviderInvocationRow | undefined;
}

function readInvocationBySlot(
  db: Db,
  attemptId: string,
  ordinal: number,
): ProviderInvocationRow | undefined {
  return db
    .prepare(
      `SELECT id, run_id, node_run_id, attempt_id, ordinal, status,
              requested_provider, requested_model, requested_profile_id,
              route_set_id, request_digest, prepared_at, started_at,
              provider_request_id, provider_session_id, provider_process_id,
              provider_process_ref, provider_session_expires_at
       FROM provider_invocations WHERE attempt_id = ? AND ordinal = ?`,
    )
    .get(attemptId, ordinal) as ProviderInvocationRow | undefined;
}

function readSnapshot(db: Db, invocationId: string): InvocationSnapshotRow | undefined {
  return db
    .prepare(
      `SELECT id, invocation_id, schema_version,
              route_manifest_json, route_digest,
              prompt_manifest_json, prompt_digest,
              context_manifest_json, context_digest,
              harness_manifest_json, harness_digest,
              policy_snapshot_hash, system_prompt_digest, user_prompt_digest,
              system_body_ref, user_body_ref,
              canonical_snapshot_json, snapshot_digest, created_at
       FROM invocation_snapshots WHERE invocation_id = ?`,
    )
    .get(invocationId) as InvocationSnapshotRow | undefined;
}

function parseStoredManifest<T>(
  invocationId: string,
  name: string,
  json: string,
  schema: z.ZodType<T>,
): T {
  try {
    const parsed: unknown = JSON.parse(json);
    return schema.parse(parsed);
  } catch (error) {
    throw tampered(
      invocationId,
      `${name} is not strict schema-valid JSON: ${error instanceof Error ? error.message : 'invalid'}`,
    );
  }
}

function parseStoredBodyRef(
  invocationId: string,
  digest: string,
  artifactRef: string,
): InvocationPromptBodyRef {
  try {
    return InvocationPromptBodyRefSchema.parse({ digest, artifactRef });
  } catch (error) {
    throw tampered(
      invocationId,
      `prompt body reference is invalid: ${error instanceof Error ? error.message : 'invalid'}`,
    );
  }
}

function assertStoredEqual(
  invocationId: string,
  field: string,
  expected: unknown,
  actual: unknown,
): void {
  if (actual !== expected) throw tampered(invocationId, `${field} does not recompute`);
}

function manifestDigest(schemaVersion: string, canonicalManifestJson: string): string {
  return sha256Id(`${schemaVersion}\0${canonicalManifestJson}`);
}

function validateOrderedEntries<T>(
  entries: readonly T[],
  position: (entry: T) => number,
  identity: (entry: T) => string,
  context: z.core.$RefinementCtx<unknown>,
): void {
  const identities = new Set<string>();
  entries.forEach((entry, index) => {
    if (position(entry) !== index) {
      context.addIssue({
        code: 'custom',
        path: [index, 'position'],
        message: 'positions must be contiguous and start at zero',
      });
    }
    const key = identity(entry);
    if (identities.has(key)) {
      context.addIssue({
        code: 'custom',
        path: [index],
        message: `duplicate manifest identity '${key}'`,
      });
    }
    identities.add(key);
  });
}

function parseReference(value: unknown, name: string): string {
  const result = ReferenceSchema.safeParse(value);
  if (!result.success) {
    throw contractError('INVOCATION_INVALID_INPUT', 'unbound', `${name} must be a reference`);
  }
  return result.data;
}

function parseOptionalReference(value: unknown, name: string): string | null {
  if (value === undefined) return null;
  return parseReference(value, name);
}

function parseOrdinal(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw contractError(
      'INVOCATION_INVALID_INPUT',
      'unbound',
      'ordinal must be a positive safe integer',
    );
  }
  return value;
}

function parseOptionalProcessId(value: number | undefined, invocationId: string): number | null {
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw contractError(
      'INVOCATION_INVALID_INPUT',
      invocationId,
      'providerProcessId must be a positive safe integer',
    );
  }
  return value;
}

function parseTimestamp(value: string, invocationId: string): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) {
    throw contractError(
      'INVOCATION_INVALID_INPUT',
      invocationId,
      'now must be a canonical ISO-8601 UTC timestamp',
    );
  }
  return value;
}

function assertAutocommit(db: Db, invocationId: string): void {
  if (db.isTransaction) {
    throw contractError(
      'INVOCATION_AMBIENT_TRANSACTION',
      invocationId,
      'snapshot preparation and start transitions require an autocommit boundary',
    );
  }
}

function contractError(
  code: InvocationContractErrorCode,
  invocationId: string,
  reason: string,
): InvocationContractError {
  return new InvocationContractError(code, invocationId, reason);
}

function tampered(invocationId: string, reason: string): InvocationContractError {
  return contractError('INVOCATION_SNAPSHOT_TAMPERED', invocationId, reason);
}
