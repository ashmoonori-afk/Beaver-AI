import { z } from 'zod';

import { canonicalJson, deepFreeze, sha256Id } from '../workflow/canonical-json.js';
import type { Db } from '../workspace/db.js';

import { verifyInvocationSnapshot } from './invocation.js';
import { type AttemptLease, withAttemptLeaseFence } from './lease.js';

export const USAGE_OBSERVATION_SCHEMA_VERSION = 'beaver.usage-observation/v1' as const;
export const COST_RECEIPT_SCHEMA_VERSION = 'beaver.invocation-cost-receipt/v1' as const;
export const USD_RATE_SCHEMA_VERSION = 'beaver.usd-rate/v1' as const;

const SHA256_PATTERN = /^sha256:[a-f0-9]{64}$/;
const REFERENCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,254}$/;
const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

const Sha256Schema = z.string().regex(SHA256_PATTERN);
const ReferenceSchema = z.string().regex(REFERENCE_PATTERN);
const TimestampSchema = z.string().datetime({ offset: true });
const TokenCountSchema = z.number().int().nonnegative().max(MAX_SAFE_INTEGER);
const UsdSchema = z
  .number()
  .finite()
  .nonnegative()
  .refine((value) => normalizeUsdPrecision(value) === value, {
    message: 'USD values may have at most 12 decimal places',
  });
const RateSchema = z.number().finite().nonnegative().max(1_000_000_000);

export const USAGE_AUTHORITIES = [
  'authoritative',
  'provider-estimated',
  'local-estimated',
  'unavailable',
] as const;
export const UsageAuthoritySchema = z.enum(USAGE_AUTHORITIES);
export type UsageAuthority = z.infer<typeof UsageAuthoritySchema>;

export const USAGE_COLLECTION_METHODS = [
  'inline-response',
  'provider-request-query',
  'unreconciled',
] as const;
export const UsageCollectionMethodSchema = z.enum(USAGE_COLLECTION_METHODS);
export type UsageCollectionMethod = z.infer<typeof UsageCollectionMethodSchema>;

const UsageTokensSchema = z
  .strictObject({
    inputTokens: TokenCountSchema,
    outputTokens: TokenCountSchema,
    cacheReadInputTokens: TokenCountSchema,
    cacheWriteInputTokens: TokenCountSchema,
  })
  .superRefine((tokens, context) => {
    const cached = tokens.cacheReadInputTokens + tokens.cacheWriteInputTokens;
    if (!Number.isSafeInteger(cached) || cached > tokens.inputTokens) {
      context.addIssue({
        code: 'custom',
        path: ['cacheReadInputTokens'],
        message: 'cache read + write input tokens must not exceed inputTokens',
      });
    }
  });
export type UsageTokens = z.output<typeof UsageTokensSchema>;

const UsageSourceSchema = z.strictObject({
  sourceId: ReferenceSchema,
  sourceVersion: ReferenceSchema,
});

const NumericUsageSchemas = [
  z.strictObject({
    authority: z.literal('authoritative'),
    source: UsageSourceSchema,
    tokens: UsageTokensSchema,
  }),
  z.strictObject({
    authority: z.literal('provider-estimated'),
    source: UsageSourceSchema,
    tokens: UsageTokensSchema,
  }),
  z.strictObject({
    authority: z.literal('local-estimated'),
    source: UsageSourceSchema,
    tokens: UsageTokensSchema,
  }),
] as const;

export const ProviderUsageInputSchema = z.discriminatedUnion('authority', [
  ...NumericUsageSchemas,
  z.strictObject({
    authority: z.literal('unavailable'),
    source: UsageSourceSchema,
    tokens: z.null(),
  }),
]);
export type ProviderUsageInput = z.input<typeof ProviderUsageInputSchema>;

const RateIdentitySchema = z.strictObject({
  schemaVersion: z.literal(USD_RATE_SCHEMA_VERSION),
  source: ReferenceSchema,
  version: ReferenceSchema,
  effectiveAt: TimestampSchema,
  currency: z.literal('USD'),
});

const TokenRateManifestSchema = RateIdentitySchema.extend({
  kind: z.literal('token-rate'),
  inputUsdPerMillion: RateSchema,
  outputUsdPerMillion: RateSchema,
  cacheReadUsdPerMillion: RateSchema,
  cacheWriteUsdPerMillion: RateSchema,
});

const ProviderReportedRateManifestSchema = RateIdentitySchema.extend({
  kind: z.literal('provider-reported'),
  reportedUsd: UsdSchema,
});

export const UsdRateManifestSchema = z.discriminatedUnion('kind', [
  TokenRateManifestSchema,
  ProviderReportedRateManifestSchema,
]);
export type UsdRateManifest = z.output<typeof UsdRateManifestSchema>;
export type UsdRateManifestInput = z.input<typeof UsdRateManifestSchema>;

const ProviderCompletionFactsSchema = z.strictObject({
  providerRequestId: ReferenceSchema.nullable(),
  observedProvider: ReferenceSchema,
  observedModel: ReferenceSchema,
  terminalStatus: z.enum(['SUCCEEDED', 'FAILED', 'CANCELLED']),
  providerResultStatus: ReferenceSchema,
  resultDigest: Sha256Schema,
  resultArtifactRef: ReferenceSchema.nullable(),
  collectionMethod: z.enum(['inline-response', 'provider-request-query']),
  usage: ProviderUsageInputSchema,
  rate: UsdRateManifestSchema.nullable(),
  observedAt: TimestampSchema,
});

export type ProviderCompletionFacts = z.input<typeof ProviderCompletionFactsSchema>;

export interface CompleteProviderInvocationUsageInput extends ProviderCompletionFacts {
  readonly lease: AttemptLease;
  readonly invocationId: string;
  /** Fence/commit time; distinct from the provider response's observedAt. */
  readonly now: string;
  /** Deterministic crash boundaries used by atomicity tests. */
  readonly afterUsageInsertBeforeCost?: (usageObservationId: string) => void;
  readonly afterCostInsertBeforeInvocationCas?: (costReceiptId: string) => void;
}

export interface MarkProviderInvocationUncertainInput {
  readonly lease: AttemptLease;
  readonly invocationId: string;
  readonly observedProvider: string;
  readonly observedModel: string;
  readonly observationSourceId: string;
  readonly observationSourceVersion: string;
  readonly reason:
    | 'provider-request-id-unavailable'
    | 'provider-lookup-unsupported'
    | 'provider-lookup-failed';
  readonly observedAt: string;
  /** Fence/commit time; distinct from the uncertainty observation time. */
  readonly now: string;
  readonly afterUsageInsertBeforeInvocationCas?: (usageObservationId: string) => void;
}

const UncertaintyReasonSchema = z.enum([
  'provider-request-id-unavailable',
  'provider-lookup-unsupported',
  'provider-lookup-failed',
]);

const UsageObservationIdentitySchema = z.strictObject({
  usageObservationId: ReferenceSchema,
  invocationId: ReferenceSchema,
  runId: ReferenceSchema,
  nodeRunId: ReferenceSchema,
  attemptId: ReferenceSchema,
  providerRequestId: ReferenceSchema.nullable(),
});

const UsageObservationCanonicalSchema = z.strictObject({
  schemaVersion: z.literal(USAGE_OBSERVATION_SCHEMA_VERSION),
  identity: UsageObservationIdentitySchema,
  provider: z.strictObject({
    observedProvider: ReferenceSchema,
    observedModel: ReferenceSchema,
  }),
  result: z.strictObject({
    invocationStatus: z.enum(['SUCCEEDED', 'FAILED', 'CANCELLED', 'UNCERTAIN']),
    providerResultStatus: ReferenceSchema,
    resultDigest: Sha256Schema,
    resultArtifactRef: ReferenceSchema.nullable(),
  }),
  usage: ProviderUsageInputSchema,
  collectionMethod: UsageCollectionMethodSchema,
  costReceiptId: ReferenceSchema.nullable(),
  observedAt: TimestampSchema,
});

export interface UsageObservation extends z.output<typeof UsageObservationCanonicalSchema> {
  readonly observationDigest: `sha256:${string}`;
}

const RateSnapshotSchema = z.strictObject({
  snapshotHash: Sha256Schema,
  manifest: UsdRateManifestSchema,
});

const CostReceiptCanonicalSchema = z.strictObject({
  schemaVersion: z.literal(COST_RECEIPT_SCHEMA_VERSION),
  identity: z.strictObject({
    costReceiptId: ReferenceSchema,
    usageObservationId: ReferenceSchema,
    invocationId: ReferenceSchema,
    runId: ReferenceSchema,
    nodeRunId: ReferenceSchema,
    attemptId: ReferenceSchema,
  }),
  usageObservationDigest: Sha256Schema,
  tokens: UsageTokensSchema,
  rate: RateSnapshotSchema,
  totalUsd: UsdSchema,
  createdAt: TimestampSchema,
});

export interface InvocationCostReceipt extends z.output<typeof CostReceiptCanonicalSchema> {
  readonly receiptDigest: `sha256:${string}`;
}

export interface ProviderUsageCompletionReceipt {
  readonly invocationId: string;
  readonly runId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly invocationStatus: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNCERTAIN';
  readonly providerRequestId: string | null;
  readonly usageObservation: UsageObservation;
  readonly costReceipt: InvocationCostReceipt | null;
  readonly replayed: boolean;
}

export type ProviderCompletionRecoveryDirective =
  | {
      readonly kind: 'query-by-provider-request-id';
      readonly invocationId: string;
      readonly providerRequestId: string;
      /** A recovery lookup may inspect the old request. It must never issue it again. */
      readonly providerRecallAllowed: false;
    }
  | {
      readonly kind: 'mark-uncertain';
      readonly invocationId: string;
      readonly providerRequestId: null;
      readonly reason: 'provider-request-id-unavailable';
      readonly providerRecallAllowed: false;
    };

export const PROVIDER_USAGE_ERROR_CODES = [
  'USAGE_INVALID_INPUT',
  'USAGE_AMBIENT_TRANSACTION',
  'USAGE_INVOCATION_NOT_FOUND',
  'USAGE_INVOCATION_STATE_REJECTED',
  'USAGE_INVOCATION_IDENTITY_MISMATCH',
  'USAGE_PROVIDER_REQUEST_ID_MISMATCH',
  'USAGE_OBSERVATION_COLLISION',
  'USAGE_RECEIPT_MISSING',
  'USAGE_COMPLETION_CAS_REJECTED',
  'USAGE_PROVENANCE_TAMPERED',
] as const;
export type ProviderUsageErrorCode = (typeof PROVIDER_USAGE_ERROR_CODES)[number];

export class ProviderUsageError extends Error {
  override readonly name = 'ProviderUsageError';

  constructor(
    readonly code: ProviderUsageErrorCode,
    readonly invocationId: string,
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(`provider usage contract rejected: ${code} ${invocationId}`, options);
  }
}

interface InvocationCompletionRow {
  readonly id: string;
  readonly run_id: string;
  readonly node_run_id: string;
  readonly attempt_id: string;
  readonly status: 'PREPARED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNCERTAIN';
  readonly requested_provider: string;
  readonly requested_model: string;
  readonly started_at: string | null;
  readonly provider_request_id: string | null;
  readonly observed_provider: string | null;
  readonly observed_model: string | null;
  readonly result_status: string | null;
  readonly result_digest: string | null;
  readonly result_artifact_ref: string | null;
  readonly completed_at: string | null;
}

interface UsageObservationRow {
  readonly id: string;
  readonly invocation_id: string;
  readonly run_id: string;
  readonly node_run_id: string;
  readonly attempt_id: string;
  readonly provider_request_id: string | null;
  readonly observed_provider: string;
  readonly observed_model: string;
  readonly invocation_status: string;
  readonly provider_result_status: string;
  readonly result_digest: string;
  readonly result_artifact_ref: string | null;
  readonly authority: string;
  readonly collection_method: string;
  readonly source_id: string;
  readonly source_version: string;
  readonly input_tokens: number | null;
  readonly output_tokens: number | null;
  readonly cache_read_input_tokens: number | null;
  readonly cache_write_input_tokens: number | null;
  readonly canonical_json: string;
  readonly observation_digest: string;
  readonly observed_at: string;
}

interface CostReceiptRow {
  readonly id: string;
  readonly usage_observation_id: string;
  readonly invocation_id: string;
  readonly run_id: string;
  readonly node_run_id: string;
  readonly attempt_id: string;
  readonly rate_kind: string;
  readonly rate_source: string;
  readonly rate_version: string;
  readonly rate_effective_at: string;
  readonly rate_snapshot_hash: string;
  readonly rate_snapshot_json: string;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_input_tokens: number;
  readonly cache_write_input_tokens: number;
  readonly total_usd: number;
  readonly canonical_json: string;
  readonly receipt_digest: string;
  readonly created_at: string;
}

interface NormalizedCompletionFacts {
  readonly providerRequestId: string | null;
  readonly observedProvider: string;
  readonly observedModel: string;
  readonly terminalStatus: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNCERTAIN';
  readonly providerResultStatus: string;
  readonly resultDigest: string;
  readonly resultArtifactRef: string | null;
  readonly collectionMethod: UsageCollectionMethod;
  readonly usage: z.output<typeof ProviderUsageInputSchema>;
  readonly rate: UsdRateManifest | null;
  readonly observedAt: string;
}

interface DerivedUsage {
  readonly observation: UsageObservation;
  readonly observationCanonicalJson: string;
  readonly costReceipt: InvocationCostReceipt | null;
  readonly costCanonicalJson: string | null;
  readonly rateSnapshotJson: string | null;
}

/**
 * Atomically bind a terminal provider result, exactly one immutable usage
 * observation, and (only for numeric usage) exactly one USD receipt under the
 * current attempt fencing token.
 */
export function completeProviderInvocationUsage(
  db: Db,
  input: CompleteProviderInvocationUsageInput,
): ProviderUsageCompletionReceipt {
  assertAutocommit(db, input.invocationId);
  const invocationId = parseReference(input.invocationId, 'invocationId');
  const facts = normalizeCompletionFacts(input, invocationId);
  const now = parseTimestamp(input.now, 'now', invocationId);
  if (Date.parse(facts.observedAt) > Date.parse(now)) {
    throw usageError(
      'USAGE_INVALID_INPUT',
      invocationId,
      'provider observation cannot postdate the completion commit',
    );
  }
  return commitCompletion(db, input.lease, invocationId, facts, now, {
    ...(input.afterUsageInsertBeforeCost !== undefined
      ? { afterUsageInsertBeforeCost: input.afterUsageInsertBeforeCost }
      : {}),
    ...(input.afterCostInsertBeforeInvocationCas !== undefined
      ? { afterCostInsertBeforeInvocationCas: input.afterCostInsertBeforeInvocationCas }
      : {}),
  });
}

/**
 * Recovery planning is read-only. It permits a lookup of the existing provider
 * request but explicitly never authorizes replaying the request itself.
 */
export function planProviderCompletionRecovery(
  db: Db,
  input: { readonly lease: AttemptLease; readonly invocationId: string; readonly now: string },
): ProviderCompletionRecoveryDirective {
  assertAutocommit(db, input.invocationId);
  const invocationId = parseReference(input.invocationId, 'invocationId');
  const now = parseTimestamp(input.now, 'now', invocationId);
  return withAttemptLeaseFence(db, { lease: input.lease, now }, (transaction) => {
    verifyInvocationSnapshot(transaction, invocationId);
    const invocation = requireInvocation(transaction, invocationId);
    assertInvocationOwner(invocation, input.lease, invocationId);
    if (invocation.status !== 'RUNNING') {
      throw usageError(
        'USAGE_INVOCATION_STATE_REJECTED',
        invocationId,
        `recovery expected RUNNING but found ${invocation.status}`,
      );
    }
    if (invocation.provider_request_id === null) {
      return deepFreeze({
        kind: 'mark-uncertain' as const,
        invocationId,
        providerRequestId: null,
        reason: 'provider-request-id-unavailable' as const,
        providerRecallAllowed: false as const,
      });
    }
    return deepFreeze({
      kind: 'query-by-provider-request-id' as const,
      invocationId,
      providerRequestId: invocation.provider_request_id,
      providerRecallAllowed: false as const,
    });
  });
}

/**
 * Permanently records an unreconciled response boundary. Usage is explicitly
 * unavailable (never numeric zero), no cost receipt is written, and the
 * invocation becomes UNCERTAIN so no automatic provider recall can occur.
 */
export function markProviderInvocationUncertain(
  db: Db,
  input: MarkProviderInvocationUncertainInput,
): ProviderUsageCompletionReceipt {
  assertAutocommit(db, input.invocationId);
  const invocationId = parseReference(input.invocationId, 'invocationId');
  const observedAt = parseTimestamp(input.observedAt, 'observedAt', invocationId);
  const now = parseTimestamp(input.now, 'now', invocationId);
  if (Date.parse(observedAt) > Date.parse(now)) {
    throw usageError(
      'USAGE_INVALID_INPUT',
      invocationId,
      'uncertainty observation cannot postdate the completion commit',
    );
  }
  const observedProvider = parseReference(input.observedProvider, 'observedProvider');
  const observedModel = parseReference(input.observedModel, 'observedModel');
  const sourceId = parseReference(input.observationSourceId, 'observationSourceId');
  const sourceVersion = parseReference(input.observationSourceVersion, 'observationSourceVersion');
  const reason = parseSchema(
    UncertaintyReasonSchema,
    input.reason,
    invocationId,
    'uncertainty reason',
  );
  const facts: NormalizedCompletionFacts = deepFreeze({
    providerRequestId: null,
    observedProvider,
    observedModel,
    terminalStatus: 'UNCERTAIN',
    providerResultStatus: reason,
    resultDigest: sha256Id(
      `beaver.provider-completion-uncertainty/v1\0${canonicalJson({
        invocationId,
        reason,
        observedProvider,
        observedModel,
        observedAt,
      })}`,
    ),
    resultArtifactRef: null,
    collectionMethod: 'unreconciled',
    usage: {
      authority: 'unavailable',
      source: { sourceId, sourceVersion },
      tokens: null,
    },
    rate: null,
    observedAt,
  });
  return commitCompletion(db, input.lease, invocationId, facts, now, {
    ...(input.afterUsageInsertBeforeInvocationCas !== undefined
      ? { afterUsageInsertBeforeCost: input.afterUsageInsertBeforeInvocationCas }
      : {}),
  });
}

/** Recompute canonical hashes, cost arithmetic, and invocation bindings. */
export function readProviderUsageCompletion(
  db: Db,
  invocationIdInput: string,
): ProviderUsageCompletionReceipt {
  const invocationId = parseReference(invocationIdInput, 'invocationId');
  verifyInvocationSnapshot(db, invocationId);
  const invocation = requireInvocation(db, invocationId);
  return readAndVerifyCompletion(db, invocation, false);
}

function commitCompletion(
  db: Db,
  lease: AttemptLease,
  invocationId: string,
  factsInput: NormalizedCompletionFacts,
  fenceNow: string,
  hooks: {
    readonly afterUsageInsertBeforeCost?: (usageObservationId: string) => void;
    readonly afterCostInsertBeforeInvocationCas?: (costReceiptId: string) => void;
  },
): ProviderUsageCompletionReceipt {
  const facts = bindStoredProviderRequestId(db, invocationId, factsInput);
  return withAttemptLeaseFence(db, { lease, now: fenceNow }, (transaction) => {
    verifyInvocationSnapshot(transaction, invocationId);
    const invocation = requireInvocation(transaction, invocationId);
    assertInvocationOwner(invocation, lease, invocationId);

    const existing = readUsageRow(transaction, invocationId);
    if (existing) {
      const committed = readAndVerifyCompletion(transaction, invocation, true);
      const expected = deriveUsage(invocation, facts);
      if (
        canonicalJson(committed.usageObservation) !== canonicalJson(expected.observation) ||
        canonicalJson(committed.costReceipt) !== canonicalJson(expected.costReceipt)
      ) {
        throw usageError(
          'USAGE_OBSERVATION_COLLISION',
          invocationId,
          'the invocation is already bound to different result, usage, or rate facts',
        );
      }
      return committed;
    }

    if (
      invocation.status === 'SUCCEEDED' ||
      invocation.status === 'FAILED' ||
      invocation.status === 'CANCELLED' ||
      invocation.status === 'UNCERTAIN'
    ) {
      throw usageError(
        'USAGE_RECEIPT_MISSING',
        invocationId,
        'terminal provider invocation is missing its usage observation',
      );
    }

    if (invocation.status !== 'RUNNING') {
      throw usageError(
        'USAGE_INVOCATION_STATE_REJECTED',
        invocationId,
        `completion expected RUNNING but found ${invocation.status}`,
      );
    }
    if (
      invocation.started_at === null ||
      Date.parse(facts.observedAt) < Date.parse(invocation.started_at)
    ) {
      throw usageError(
        'USAGE_INVALID_INPUT',
        invocationId,
        'provider observation cannot precede the committed invocation start',
      );
    }
    assertProviderRequestBinding(invocation, facts, invocationId);
    const derived = deriveUsage(invocation, facts);
    insertUsageObservation(transaction, derived);
    runFaultHook(
      hooks.afterUsageInsertBeforeCost,
      derived.observation.identity.usageObservationId,
      invocationId,
    );
    if (derived.costReceipt !== null) {
      insertCostReceipt(transaction, derived);
      runFaultHook(
        hooks.afterCostInsertBeforeInvocationCas,
        derived.costReceipt.identity.costReceiptId,
        invocationId,
      );
    }

    const providerRequestId = facts.providerRequestId ?? invocation.provider_request_id;
    const updated = transaction
      .prepare(
        `UPDATE provider_invocations
         SET status = ?, provider_request_id = ?, observed_provider = ?, observed_model = ?,
             result_status = ?, result_digest = ?, result_artifact_ref = ?, completed_at = ?
         WHERE id = ? AND attempt_id = ? AND status = 'RUNNING'
           AND (provider_request_id IS NULL OR provider_request_id IS ?)
         RETURNING id`,
      )
      .get(
        facts.terminalStatus,
        providerRequestId,
        facts.observedProvider,
        facts.observedModel,
        facts.providerResultStatus,
        facts.resultDigest,
        facts.resultArtifactRef,
        facts.observedAt,
        invocationId,
        lease.attemptId,
        providerRequestId,
      );
    if (!updated) {
      throw usageError(
        'USAGE_COMPLETION_CAS_REJECTED',
        invocationId,
        'RUNNING completion compare-and-swap wrote zero rows',
      );
    }
    return readAndVerifyCompletion(
      transaction,
      requireInvocation(transaction, invocationId),
      false,
    );
  });
}

function bindStoredProviderRequestId(
  db: Db,
  invocationId: string,
  facts: NormalizedCompletionFacts,
): NormalizedCompletionFacts {
  const invocation = requireInvocation(db, invocationId);
  if (facts.collectionMethod === 'unreconciled') {
    return deepFreeze({
      ...facts,
      providerRequestId: invocation.provider_request_id,
    });
  }
  return facts;
}

function deriveUsage(
  invocation: InvocationCompletionRow,
  facts: NormalizedCompletionFacts,
): DerivedUsage {
  const usageObservationId = deriveUsageObservationId(invocation.id);
  const costReceiptId =
    facts.usage.authority === 'unavailable' ? null : deriveCostReceiptId(usageObservationId);
  const observationBody = {
    schemaVersion: USAGE_OBSERVATION_SCHEMA_VERSION,
    identity: {
      usageObservationId,
      invocationId: invocation.id,
      runId: invocation.run_id,
      nodeRunId: invocation.node_run_id,
      attemptId: invocation.attempt_id,
      providerRequestId: facts.providerRequestId ?? invocation.provider_request_id,
    },
    provider: {
      observedProvider: facts.observedProvider,
      observedModel: facts.observedModel,
    },
    result: {
      invocationStatus: facts.terminalStatus,
      providerResultStatus: facts.providerResultStatus,
      resultDigest: facts.resultDigest,
      resultArtifactRef: facts.resultArtifactRef,
    },
    usage: facts.usage,
    collectionMethod: facts.collectionMethod,
    costReceiptId,
    observedAt: facts.observedAt,
  };
  const parsedObservation = UsageObservationCanonicalSchema.parse(observationBody);
  const observationCanonicalJson = canonicalJson(parsedObservation);
  const observation: UsageObservation = deepFreeze({
    ...parsedObservation,
    observationDigest: versionedHash(USAGE_OBSERVATION_SCHEMA_VERSION, observationCanonicalJson),
  });

  if (facts.usage.authority === 'unavailable') {
    if (facts.rate !== null) {
      throw usageError(
        'USAGE_INVALID_INPUT',
        invocation.id,
        'unavailable usage must not carry a numeric rate or cost receipt',
      );
    }
    return deepFreeze({
      observation,
      observationCanonicalJson,
      costReceipt: null,
      costCanonicalJson: null,
      rateSnapshotJson: null,
    });
  }
  if (facts.rate === null) {
    throw usageError(
      'USAGE_INVALID_INPUT',
      invocation.id,
      'numeric usage requires an immutable USD rate row',
    );
  }
  if (Date.parse(facts.rate.effectiveAt) > Date.parse(facts.observedAt)) {
    throw usageError(
      'USAGE_INVALID_INPUT',
      invocation.id,
      'USD rate effectiveAt cannot postdate the provider usage observation',
    );
  }
  const rateSnapshotJson = canonicalJson(facts.rate);
  const rateSnapshotHash = versionedHash(USD_RATE_SCHEMA_VERSION, rateSnapshotJson);
  const totalUsd = calculateUsd(facts.usage.tokens, facts.rate, invocation.id);
  const costBody = {
    schemaVersion: COST_RECEIPT_SCHEMA_VERSION,
    identity: {
      costReceiptId: costReceiptId!,
      usageObservationId,
      invocationId: invocation.id,
      runId: invocation.run_id,
      nodeRunId: invocation.node_run_id,
      attemptId: invocation.attempt_id,
    },
    usageObservationDigest: observation.observationDigest,
    tokens: facts.usage.tokens,
    rate: { snapshotHash: rateSnapshotHash, manifest: facts.rate },
    totalUsd,
    createdAt: facts.observedAt,
  };
  const parsedCost = CostReceiptCanonicalSchema.parse(costBody);
  const costCanonicalJson = canonicalJson(parsedCost);
  const costReceipt: InvocationCostReceipt = deepFreeze({
    ...parsedCost,
    receiptDigest: versionedHash(COST_RECEIPT_SCHEMA_VERSION, costCanonicalJson),
  });
  return deepFreeze({
    observation,
    observationCanonicalJson,
    costReceipt,
    costCanonicalJson,
    rateSnapshotJson,
  });
}

function insertUsageObservation(db: Db, derived: DerivedUsage): void {
  const observation = derived.observation;
  const tokens = observation.usage.tokens;
  db.prepare(
    `INSERT INTO usage_observations
      (id, invocation_id, run_id, node_run_id, attempt_id, provider_request_id,
       observed_provider, observed_model, invocation_status, provider_result_status,
       result_digest, result_artifact_ref, authority, collection_method,
       source_id, source_version, input_tokens, output_tokens,
       cache_read_input_tokens, cache_write_input_tokens,
       canonical_json, observation_digest, observed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    observation.identity.usageObservationId,
    observation.identity.invocationId,
    observation.identity.runId,
    observation.identity.nodeRunId,
    observation.identity.attemptId,
    observation.identity.providerRequestId,
    observation.provider.observedProvider,
    observation.provider.observedModel,
    observation.result.invocationStatus,
    observation.result.providerResultStatus,
    observation.result.resultDigest,
    observation.result.resultArtifactRef,
    observation.usage.authority,
    observation.collectionMethod,
    observation.usage.source.sourceId,
    observation.usage.source.sourceVersion,
    tokens?.inputTokens ?? null,
    tokens?.outputTokens ?? null,
    tokens?.cacheReadInputTokens ?? null,
    tokens?.cacheWriteInputTokens ?? null,
    derived.observationCanonicalJson,
    observation.observationDigest,
    observation.observedAt,
  );
}

function insertCostReceipt(db: Db, derived: DerivedUsage): void {
  const receipt = derived.costReceipt!;
  db.prepare(
    `INSERT INTO invocation_cost_receipts
      (id, usage_observation_id, invocation_id, run_id, node_run_id, attempt_id,
       rate_kind, rate_source, rate_version, rate_effective_at,
       rate_snapshot_hash, rate_snapshot_json,
       input_tokens, output_tokens, cache_read_input_tokens, cache_write_input_tokens,
       total_usd, canonical_json, receipt_digest, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    receipt.identity.costReceiptId,
    receipt.identity.usageObservationId,
    receipt.identity.invocationId,
    receipt.identity.runId,
    receipt.identity.nodeRunId,
    receipt.identity.attemptId,
    receipt.rate.manifest.kind,
    receipt.rate.manifest.source,
    receipt.rate.manifest.version,
    receipt.rate.manifest.effectiveAt,
    receipt.rate.snapshotHash,
    derived.rateSnapshotJson,
    receipt.tokens.inputTokens,
    receipt.tokens.outputTokens,
    receipt.tokens.cacheReadInputTokens,
    receipt.tokens.cacheWriteInputTokens,
    receipt.totalUsd,
    derived.costCanonicalJson,
    receipt.receiptDigest,
    receipt.createdAt,
  );
}

function readAndVerifyCompletion(
  db: Db,
  invocation: InvocationCompletionRow,
  replayed: boolean,
): ProviderUsageCompletionReceipt {
  const row = readUsageRow(db, invocation.id);
  if (!row) {
    throw usageError(
      'USAGE_RECEIPT_MISSING',
      invocation.id,
      'provider invocation has no immutable usage observation',
    );
  }
  const observationBody = parseCanonical(
    UsageObservationCanonicalSchema,
    row.canonical_json,
    invocation.id,
    'usage observation',
  );
  const observationCanonicalJson = canonicalJson(observationBody);
  const observation: UsageObservation = deepFreeze({
    ...observationBody,
    observationDigest: versionedHash(USAGE_OBSERVATION_SCHEMA_VERSION, observationCanonicalJson),
  });
  assertUsageRow(row, observation, invocation);

  const costRow = readCostRow(db, invocation.id);
  let costReceipt: InvocationCostReceipt | null = null;
  if (observation.usage.authority === 'unavailable') {
    if (costRow !== null || observation.costReceiptId !== null) {
      throw tampered(invocation.id, 'unavailable usage has a numeric cost receipt');
    }
  } else {
    if (!costRow || observation.costReceiptId === null) {
      throw usageError(
        'USAGE_RECEIPT_MISSING',
        invocation.id,
        'numeric usage has no immutable USD cost receipt',
      );
    }
    const costBody = parseCanonical(
      CostReceiptCanonicalSchema,
      costRow.canonical_json,
      invocation.id,
      'cost receipt',
    );
    const costCanonicalJson = canonicalJson(costBody);
    costReceipt = deepFreeze({
      ...costBody,
      receiptDigest: versionedHash(COST_RECEIPT_SCHEMA_VERSION, costCanonicalJson),
    });
    assertCostRow(costRow, costReceipt, observation, invocation);
  }
  assertInvocationCompletion(invocation, observation);
  return deepFreeze({
    invocationId: invocation.id,
    runId: invocation.run_id,
    nodeRunId: invocation.node_run_id,
    attemptId: invocation.attempt_id,
    invocationStatus: observation.result.invocationStatus,
    providerRequestId: observation.identity.providerRequestId,
    usageObservation: observation,
    costReceipt,
    replayed,
  });
}

function assertUsageRow(
  row: UsageObservationRow,
  observation: UsageObservation,
  invocation: InvocationCompletionRow,
): void {
  const tokens = observation.usage.tokens;
  const values: ReadonlyArray<readonly [unknown, unknown]> = [
    [row.id, observation.identity.usageObservationId],
    [row.invocation_id, observation.identity.invocationId],
    [row.run_id, observation.identity.runId],
    [row.node_run_id, observation.identity.nodeRunId],
    [row.attempt_id, observation.identity.attemptId],
    [row.provider_request_id, observation.identity.providerRequestId],
    [row.observed_provider, observation.provider.observedProvider],
    [row.observed_model, observation.provider.observedModel],
    [row.invocation_status, observation.result.invocationStatus],
    [row.provider_result_status, observation.result.providerResultStatus],
    [row.result_digest, observation.result.resultDigest],
    [row.result_artifact_ref, observation.result.resultArtifactRef],
    [row.authority, observation.usage.authority],
    [row.collection_method, observation.collectionMethod],
    [row.source_id, observation.usage.source.sourceId],
    [row.source_version, observation.usage.source.sourceVersion],
    [row.input_tokens, tokens?.inputTokens ?? null],
    [row.output_tokens, tokens?.outputTokens ?? null],
    [row.cache_read_input_tokens, tokens?.cacheReadInputTokens ?? null],
    [row.cache_write_input_tokens, tokens?.cacheWriteInputTokens ?? null],
    [row.observation_digest, observation.observationDigest],
    [row.observed_at, observation.observedAt],
    [observation.identity.invocationId, invocation.id],
    [observation.identity.runId, invocation.run_id],
    [observation.identity.nodeRunId, invocation.node_run_id],
    [observation.identity.attemptId, invocation.attempt_id],
  ];
  if (values.some(([actual, expected]) => actual !== expected)) {
    throw tampered(invocation.id, 'usage row does not match its canonical observation');
  }
}

function assertCostRow(
  row: CostReceiptRow,
  receipt: InvocationCostReceipt,
  observation: UsageObservation,
  invocation: InvocationCompletionRow,
): void {
  const { receiptDigest: _receiptDigest, ...canonicalReceipt } = receipt;
  const recalculated = calculateUsd(receipt.tokens, receipt.rate.manifest, invocation.id);
  const rateJson = canonicalJson(receipt.rate.manifest);
  const values: ReadonlyArray<readonly [unknown, unknown]> = [
    [row.id, receipt.identity.costReceiptId],
    [row.usage_observation_id, receipt.identity.usageObservationId],
    [row.invocation_id, receipt.identity.invocationId],
    [row.run_id, receipt.identity.runId],
    [row.node_run_id, receipt.identity.nodeRunId],
    [row.attempt_id, receipt.identity.attemptId],
    [row.rate_kind, receipt.rate.manifest.kind],
    [row.rate_source, receipt.rate.manifest.source],
    [row.rate_version, receipt.rate.manifest.version],
    [row.rate_effective_at, receipt.rate.manifest.effectiveAt],
    [row.rate_snapshot_hash, receipt.rate.snapshotHash],
    [row.rate_snapshot_json, rateJson],
    [row.input_tokens, receipt.tokens.inputTokens],
    [row.output_tokens, receipt.tokens.outputTokens],
    [row.cache_read_input_tokens, receipt.tokens.cacheReadInputTokens],
    [row.cache_write_input_tokens, receipt.tokens.cacheWriteInputTokens],
    [row.total_usd, receipt.totalUsd],
    [row.canonical_json, canonicalJson(canonicalReceipt)],
    [row.receipt_digest, receipt.receiptDigest],
    [row.created_at, receipt.createdAt],
    [receipt.usageObservationDigest, observation.observationDigest],
    [receipt.identity.costReceiptId, observation.costReceiptId],
    [receipt.identity.invocationId, invocation.id],
    [receipt.totalUsd, recalculated],
    [receipt.rate.snapshotHash, versionedHash(USD_RATE_SCHEMA_VERSION, rateJson)],
  ];
  if (values.some(([actual, expected]) => actual !== expected)) {
    throw tampered(invocation.id, 'cost row does not match its canonical receipt or rate');
  }
}

function assertInvocationCompletion(
  invocation: InvocationCompletionRow,
  observation: UsageObservation,
): void {
  const values: ReadonlyArray<readonly [unknown, unknown]> = [
    [invocation.status, observation.result.invocationStatus],
    [invocation.provider_request_id, observation.identity.providerRequestId],
    [invocation.observed_provider, observation.provider.observedProvider],
    [invocation.observed_model, observation.provider.observedModel],
    [invocation.result_status, observation.result.providerResultStatus],
    [invocation.result_digest, observation.result.resultDigest],
    [invocation.result_artifact_ref, observation.result.resultArtifactRef],
    [invocation.completed_at, observation.observedAt],
  ];
  if (values.some(([actual, expected]) => actual !== expected)) {
    throw tampered(invocation.id, 'provider invocation completion does not match usage provenance');
  }
}

function normalizeCompletionFacts(
  input: CompleteProviderInvocationUsageInput,
  invocationId: string,
): NormalizedCompletionFacts {
  const parsed = ProviderCompletionFactsSchema.safeParse({
    providerRequestId: input.providerRequestId,
    observedProvider: input.observedProvider,
    observedModel: input.observedModel,
    terminalStatus: input.terminalStatus,
    providerResultStatus: input.providerResultStatus,
    resultDigest: input.resultDigest,
    resultArtifactRef: input.resultArtifactRef,
    collectionMethod: input.collectionMethod,
    usage: input.usage,
    rate: input.rate,
    observedAt: input.observedAt,
  });
  if (!parsed.success) {
    throw usageError('USAGE_INVALID_INPUT', invocationId, z.prettifyError(parsed.error), {
      cause: parsed.error,
    });
  }
  if (parsed.data.usage.authority === 'unavailable' && parsed.data.rate !== null) {
    throw usageError(
      'USAGE_INVALID_INPUT',
      invocationId,
      'unavailable usage must not include a USD rate row',
    );
  }
  if (parsed.data.usage.authority !== 'unavailable' && parsed.data.rate === null) {
    throw usageError('USAGE_INVALID_INPUT', invocationId, 'numeric usage requires a USD rate row');
  }
  if (
    parsed.data.collectionMethod === 'provider-request-query' &&
    parsed.data.providerRequestId === null
  ) {
    throw usageError(
      'USAGE_INVALID_INPUT',
      invocationId,
      'provider-request-query requires the original provider request ID',
    );
  }
  return deepFreeze(parsed.data);
}

function assertProviderRequestBinding(
  invocation: InvocationCompletionRow,
  facts: NormalizedCompletionFacts,
  invocationId: string,
): void {
  if (
    invocation.provider_request_id !== null &&
    invocation.provider_request_id !== facts.providerRequestId
  ) {
    throw usageError(
      'USAGE_PROVIDER_REQUEST_ID_MISMATCH',
      invocationId,
      'completion provider request ID differs from the committed invocation request ID',
    );
  }
  if (
    facts.collectionMethod === 'provider-request-query' &&
    invocation.provider_request_id !== facts.providerRequestId
  ) {
    throw usageError(
      'USAGE_PROVIDER_REQUEST_ID_MISMATCH',
      invocationId,
      'reconciliation must use the exact committed provider request ID',
    );
  }
}

function calculateUsd(tokens: UsageTokens, rate: UsdRateManifest, invocationId: string): number {
  if (rate.kind === 'provider-reported') return normalizeUsd(rate.reportedUsd, invocationId);
  const uncachedInput =
    tokens.inputTokens - tokens.cacheReadInputTokens - tokens.cacheWriteInputTokens;
  const total =
    (uncachedInput * rate.inputUsdPerMillion +
      tokens.outputTokens * rate.outputUsdPerMillion +
      tokens.cacheReadInputTokens * rate.cacheReadUsdPerMillion +
      tokens.cacheWriteInputTokens * rate.cacheWriteUsdPerMillion) /
    1_000_000;
  return normalizeUsd(total, invocationId);
}

function normalizeUsd(value: number, invocationId: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw usageError('USAGE_INVALID_INPUT', invocationId, 'calculated USD must be finite');
  }
  return normalizeUsdPrecision(value);
}

function normalizeUsdPrecision(value: number): number {
  return Math.round(value * 1_000_000_000_000) / 1_000_000_000_000;
}

function deriveUsageObservationId(invocationId: string): string {
  return `usage:${sha256Id(`beaver.usage-observation-identity/v1\0${invocationId}`)}`;
}

function deriveCostReceiptId(usageObservationId: string): string {
  return `cost:${sha256Id(`beaver.invocation-cost-identity/v1\0${usageObservationId}`)}`;
}

function requireInvocation(db: Db, invocationId: string): InvocationCompletionRow {
  const row = db
    .prepare(
      `SELECT id, run_id, node_run_id, attempt_id, status,
              requested_provider, requested_model, started_at, provider_request_id,
              observed_provider, observed_model, result_status, result_digest,
              result_artifact_ref, completed_at
       FROM provider_invocations WHERE id = ?`,
    )
    .get(invocationId) as InvocationCompletionRow | undefined;
  if (!row) {
    throw usageError(
      'USAGE_INVOCATION_NOT_FOUND',
      invocationId,
      'provider invocation does not exist',
    );
  }
  return row;
}

function readUsageRow(db: Db, invocationId: string): UsageObservationRow | undefined {
  return db
    .prepare('SELECT * FROM usage_observations WHERE invocation_id = ?')
    .get(invocationId) as UsageObservationRow | undefined;
}

function readCostRow(db: Db, invocationId: string): CostReceiptRow | null {
  return (
    (db
      .prepare('SELECT * FROM invocation_cost_receipts WHERE invocation_id = ?')
      .get(invocationId) as CostReceiptRow | undefined) ?? null
  );
}

function assertInvocationOwner(
  invocation: InvocationCompletionRow,
  lease: AttemptLease,
  invocationId: string,
): void {
  if (
    invocation.attempt_id !== lease.attemptId ||
    invocation.node_run_id !== lease.nodeRunId ||
    invocation.run_id !== lease.runId
  ) {
    throw usageError(
      'USAGE_INVOCATION_IDENTITY_MISMATCH',
      invocationId,
      'invocation identity does not match the fenced attempt/run/node',
    );
  }
}

function parseCanonical<T>(
  schema: z.ZodType<T>,
  json: string,
  invocationId: string,
  label: string,
): T {
  try {
    const raw = JSON.parse(json) as unknown;
    const parsed = schema.parse(raw);
    if (canonicalJson(parsed) !== json) throw new Error(`${label} JSON is not canonical`);
    return parsed;
  } catch (error) {
    throw tampered(invocationId, `${label} is invalid`, error);
  }
}

function parseReference(value: unknown, field: string): string {
  const parsed = ReferenceSchema.safeParse(value);
  if (!parsed.success) {
    throw usageError('USAGE_INVALID_INPUT', 'unbound', `${field} must be a stable reference`, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

function parseSchema<T>(
  schema: z.ZodType<T>,
  value: unknown,
  invocationId: string,
  field: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw usageError('USAGE_INVALID_INPUT', invocationId, `${field} is invalid`, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

function parseTimestamp(value: unknown, field: string, invocationId: string): string {
  const parsed = TimestampSchema.safeParse(value);
  if (!parsed.success) {
    throw usageError('USAGE_INVALID_INPUT', invocationId, `${field} must be an ISO timestamp`, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

function assertAutocommit(db: Db, invocationId: string): void {
  if (db.isTransaction) {
    throw usageError(
      'USAGE_AMBIENT_TRANSACTION',
      invocationId,
      'provider completion requires an autocommit boundary',
    );
  }
}

function runFaultHook(
  hook: ((id: string) => void) | undefined,
  id: string,
  invocationId: string,
): void {
  if (!hook) return;
  const result = hook(id) as unknown;
  if (result instanceof Promise) {
    throw usageError(
      'USAGE_INVALID_INPUT',
      invocationId,
      'provider completion transaction hooks must be synchronous',
    );
  }
}

function versionedHash(version: string, canonical: string): `sha256:${string}` {
  return sha256Id(`${version}\0${canonical}`);
}

function tampered(invocationId: string, reason: string, cause?: unknown): ProviderUsageError {
  return usageError('USAGE_PROVENANCE_TAMPERED', invocationId, reason, { cause });
}

function usageError(
  code: ProviderUsageErrorCode,
  invocationId: string,
  reason: string,
  options?: ErrorOptions,
): ProviderUsageError {
  return new ProviderUsageError(code, invocationId, reason, options);
}
