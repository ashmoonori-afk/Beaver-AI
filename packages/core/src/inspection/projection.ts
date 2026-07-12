import { listWorkflowEventsSince } from '../events/follow.js';
import type { WorkflowEventCorrelation } from '../events/schema.js';
import { canonicalJson, deepFreeze, sha256Id } from '../workflow/canonical-json.js';
import type { Db } from '../workspace/db.js';
import { withTransaction } from '../workspace/transaction.js';

export interface InspectionRunIdentity {
  readonly runId: string;
  readonly executionId: string;
  readonly workflowVersionId: string;
  readonly irHash: string;
  readonly status: string;
  readonly parentRunId: string | null;
  readonly forkNodeKey: string | null;
  readonly goalDigest: string;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly leaseOwnerHash: string | null;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt: string | null;
  readonly cancellationRequestedAt: string | null;
  readonly cancellationRequestedByHash: string | null;
  readonly cancellationReasonDigest: string | null;
}

export interface InspectionNode {
  readonly nodeRunId: string;
  readonly nodeKey: string;
  readonly nodeIndex: number;
  readonly kind: string;
  readonly nodeSpecHash: string;
  readonly status: string;
  readonly outputDigest: string | null;
  readonly failureCode: string | null;
}

export interface InspectionAttempt {
  readonly attemptId: string;
  readonly nodeRunId: string;
  readonly ordinal: number;
  readonly idempotencyKey: string;
  readonly status: string;
  readonly leaseEpoch: number;
  readonly recoveryCount: number;
  readonly resultDigest: string | null;
  readonly failureCode: string | null;
}

export interface InspectionRouteSet {
  readonly routeSetId: string;
  readonly workflowVersionId: string;
  readonly catalogSnapshotId: string;
  readonly policySnapshotHash: string;
  readonly recommendationId: string;
  readonly approvalGrantId: string | null;
  readonly routeHash: string;
  readonly createdAt: string;
}

export interface InspectionModelCatalog {
  readonly catalogSnapshotId: string;
  readonly schemaVersion: string;
  readonly catalogHash: string;
  readonly sourceDigest: string;
  readonly effectiveAt: string;
}

export interface InspectionInvocation {
  readonly invocationId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly ordinal: number;
  readonly status: string;
  readonly requestedProvider: string;
  readonly requestedModel: string;
  readonly requestedProfileId: string;
  readonly observedProvider: string | null;
  readonly observedModel: string | null;
  readonly routeSetId: string | null;
  readonly requestDigest: string;
  readonly resultStatus: string | null;
  readonly resultDigest: string | null;
  readonly providerRequestIdHash: string | null;
  readonly providerSessionIdHash: string | null;
  readonly preparedAt: string;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

export interface InspectionInvocationSnapshot {
  readonly invocationId: string;
  readonly schemaVersion: string;
  readonly routeDigest: string;
  readonly promptDigest: string;
  readonly contextDigest: string;
  readonly harnessDigest: string;
  readonly policySnapshotHash: string;
  readonly systemPromptDigest: string;
  readonly userPromptDigest: string;
  readonly snapshotDigest: string;
}

export interface InspectionPromptSnapshot {
  readonly promptSnapshotId: string;
  readonly invocationId: string;
  readonly schemaVersion: string;
  readonly profileId: string;
  readonly presetId: string | null;
  readonly presetVersion: string | null;
  readonly manifestHash: string;
  readonly bundleHash: string;
  readonly deliveryHash: string;
  readonly systemPromptHash: string;
  readonly userPromptHash: string;
  readonly components: readonly InspectionPromptComponent[];
}

export interface InspectionPromptComponent {
  readonly position: number;
  readonly componentId: string;
  readonly sourceKind: string;
  readonly trust: 'trusted-instruction' | 'untrusted-data';
  readonly componentHash: string;
}

export interface InspectionContextManifest {
  readonly contextManifestId: string;
  readonly invocationId: string;
  readonly schemaVersion: string;
  readonly manifestHash: string;
  readonly totalByteLength: number;
}

export interface InspectionEvidenceBundle {
  readonly evidenceBundleId: string;
  readonly bundleHash: string;
  readonly analyzerVersion: string;
  readonly nodeRunId: string;
  readonly nodeKey: string;
  readonly attemptId: string;
  readonly attemptOrdinal: number;
  readonly attemptLeaseEpoch: number;
  readonly workspaceId: string;
  readonly workspaceGeneration: number;
  readonly workspaceRecordHash: string;
  readonly baseCommit: string;
  readonly baseTree: string;
  readonly headCommit: string;
  readonly headTree: string;
  readonly evidenceSubjectHash: string;
  readonly verificationPolicyHash: string;
  readonly changeManifestHash: string;
  readonly providerProvenanceHash: string;
  readonly artifactManifestHash: string;
  readonly integrationSnapshotHash: string | null;
  readonly verdict: 'pass' | 'fail' | 'inconclusive';
}

export interface InspectionVerificationResult {
  readonly verificationResultId: string;
  readonly evidenceBundleId: string;
  readonly obligationId: string;
  readonly evidenceKind: 'command' | 'artifact' | 'evaluator';
  readonly verdict: 'pass' | 'fail' | 'inconclusive';
  readonly resultHash: string;
}

export interface InspectionReviewVerdict {
  readonly reviewVerdictId: string;
  readonly evidenceBundleId: string;
  readonly evaluationId: string;
  readonly obligationId: string;
  readonly providerInvocationId: string;
  readonly invocationSnapshotHash: string;
  readonly verdict: 'pass' | 'fail' | 'inconclusive';
  readonly resultHash: string;
}

export interface InspectionArtifact {
  readonly provenanceId: string;
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly workspaceGeneration: number;
  readonly workspaceRecordHash: string;
  readonly artifactId: string;
  readonly artifactKind: string;
  readonly producerKind: string;
  readonly contentHash: string;
  readonly byteLength: number;
  readonly observedRealpathHash: string | null;
  readonly collectorId: string;
  readonly collectorVersion: string;
  readonly collectorAttestationHash: string;
  readonly retentionClass: string;
}

export interface InspectionEffect {
  readonly effectId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly invocationId: string | null;
  readonly effectKey: string;
  readonly kind: string;
  readonly status: string;
  readonly requestDigest: string;
  readonly policySnapshotHash: string;
  readonly leaseEpoch: number;
  readonly capabilityLeaseId: string | null;
  readonly capabilityLeaseGeneration: number | null;
  readonly guardDecisionId: string | null;
  readonly approvalGrantId: string | null;
  readonly externalIdHash: string | null;
  readonly resultDigest: string | null;
  readonly reconciliationDigest: string | null;
  readonly uncertaintyReasonDigest: string | null;
  readonly parentEffectId: string | null;
}

export interface InspectionCheckpoint {
  readonly checkpointId: string;
  readonly kind: string;
  readonly lifecycleState: 'OPEN' | 'DECIDED' | 'EXPIRED' | 'CANCELLED';
  readonly ownerKind: 'run' | 'node' | 'effect';
  readonly ownerId: string;
  readonly nodeRunId: string | null;
  readonly effectId: string | null;
  readonly generation: number;
  readonly payloadDigest: string;
  readonly promptHash: string;
  readonly decisionDigest: string | null;
  readonly approvedSnapshotHash: string | null;
  readonly approvalGrantId: string | null;
}

export interface InspectionCostObservation {
  readonly observationId: string;
  readonly source: 'cost' | 'cost-tick';
  readonly agentId: string | null;
  readonly taskId: string | null;
  readonly provider: string;
  readonly model: string;
  readonly tokensIn: number;
  readonly tokensOut: number;
  readonly usd: number;
  readonly observedAt: string;
}

export interface InspectionUsageObservation {
  readonly usageObservationId: string;
  readonly invocationId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly providerRequestIdHash: string | null;
  readonly observedProvider: string;
  readonly observedModel: string;
  readonly invocationStatus: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNCERTAIN';
  readonly providerResultStatus: string;
  readonly resultDigest: string;
  readonly resultArtifactRefHash: string | null;
  readonly authority: 'authoritative' | 'provider-estimated' | 'local-estimated' | 'unavailable';
  readonly collectionMethod: 'inline-response' | 'provider-request-query' | 'unreconciled';
  readonly sourceId: string;
  readonly sourceVersion: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly cacheReadInputTokens: number | null;
  readonly cacheWriteInputTokens: number | null;
  readonly observationDigest: string;
  readonly observedAt: string;
}

export interface InspectionInvocationCostReceipt {
  readonly costReceiptId: string;
  readonly usageObservationId: string;
  readonly invocationId: string;
  readonly nodeRunId: string;
  readonly attemptId: string;
  readonly rateKind: 'token-rate' | 'provider-reported';
  readonly rateSource: string;
  readonly rateVersion: string;
  readonly rateEffectiveAt: string;
  readonly rateSnapshotHash: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheWriteInputTokens: number;
  readonly totalUsd: number;
  readonly receiptDigest: string;
  readonly createdAt: string;
}

export interface InspectionCostSummary {
  readonly receiptCount: number;
  readonly receiptTokensIn: number;
  readonly receiptTokensOut: number;
  readonly receiptUsd: number;
  readonly tickCount: number;
  readonly tickTokensIn: number;
  readonly tickTokensOut: number;
  readonly tickUsd: number;
  readonly usageObservationCount: number;
  readonly unavailableUsageCount: number;
  readonly invocationCostReceiptCount: number;
  readonly invocationCostUsd: number;
}

export interface InspectionEvent {
  readonly eventId: number;
  readonly type: string;
  readonly occurredAt: string;
  readonly source: string;
  readonly nodeRunId: string | null;
  readonly attemptId: string | null;
  readonly correlation: WorkflowEventCorrelation;
  readonly payloadDigest: string;
}

export interface InspectionCausalLink {
  readonly kind:
    | 'run-route'
    | 'catalog-route'
    | 'approval-route'
    | 'node-attempt'
    | 'node-invocation'
    | 'attempt-invocation'
    | 'route-invocation'
    | 'invocation-snapshot'
    | 'invocation-prompt'
    | 'invocation-context'
    | 'attempt-evidence'
    | 'bundle-verification'
    | 'bundle-review'
    | 'invocation-review'
    | 'attempt-artifact'
    | 'attempt-effect'
    | 'invocation-effect'
    | 'guard-effect'
    | 'approval-effect'
    | 'parent-effect'
    | 'run-cost'
    | 'invocation-usage'
    | 'usage-cost'
    | 'event-node'
    | 'event-attempt'
    | 'event-route'
    | 'event-prompt'
    | 'event-context'
    | 'event-evidence'
    | 'event-checkpoint'
    | 'event-effect'
    | 'event-causation';
  readonly fromId: string;
  readonly toId: string;
}

export interface RunInspection {
  readonly schemaVersion: 'beaver.run-inspection/v1';
  readonly redaction: {
    readonly policy: 'hashes-and-identifiers-only/v1';
    readonly omitted: readonly [
      'raw-goal',
      'raw-prompt',
      'raw-context',
      'actor-json',
      'provider-session',
      'external-effect-reference',
      'secret-bearing-json',
    ];
  };
  readonly run: InspectionRunIdentity;
  readonly catalogs: readonly InspectionModelCatalog[];
  readonly routes: readonly InspectionRouteSet[];
  readonly nodes: readonly InspectionNode[];
  readonly attempts: readonly InspectionAttempt[];
  readonly invocations: readonly InspectionInvocation[];
  readonly invocationSnapshots: readonly InspectionInvocationSnapshot[];
  readonly prompts: readonly InspectionPromptSnapshot[];
  readonly contexts: readonly InspectionContextManifest[];
  readonly evidenceBundles: readonly InspectionEvidenceBundle[];
  readonly verificationResults: readonly InspectionVerificationResult[];
  readonly reviewVerdicts: readonly InspectionReviewVerdict[];
  readonly artifacts: readonly InspectionArtifact[];
  readonly effects: readonly InspectionEffect[];
  readonly checkpoints: readonly InspectionCheckpoint[];
  readonly costs: readonly InspectionCostObservation[];
  readonly usageObservations: readonly InspectionUsageObservation[];
  readonly invocationCostReceipts: readonly InspectionInvocationCostReceipt[];
  readonly costSummary: InspectionCostSummary;
  readonly events: readonly InspectionEvent[];
  readonly causation: readonly InspectionCausalLink[];
}

interface RunRow {
  id: string;
  execution_id: string | null;
  workflow_version_id: string | null;
  ir_hash: string | null;
  runtime_schema_version: string;
  status: string;
  parent_run_id: string | null;
  fork_node_key: string | null;
  goal: string;
  started_at: string;
  ended_at: string | null;
  lease_owner: string | null;
  lease_epoch: number;
  lease_expires_at: string | null;
  cancellation_requested_at: string | null;
  cancellation_requested_by: string | null;
  cancellation_reason: string | null;
}

/**
 * Build the terminal/API inspection surface from immutable hashes and durable
 * identifiers. No raw prompt, context, actor, provider session, or effect
 * external-reference value crosses this boundary.
 */
export function inspectRun(db: Db, runId: string): RunInspection {
  if (runId.trim().length === 0) throw new Error('inspectRun: runId must be non-empty');
  return withTransaction(db, () => {
    const row = db
      .prepare(
        `SELECT id, execution_id, workflow_version_id, ir_hash, runtime_schema_version,
                status, parent_run_id, fork_node_key, goal, started_at, ended_at,
                lease_owner, lease_epoch, lease_expires_at,
                cancellation_requested_at, cancellation_requested_by, cancellation_reason
         FROM runs WHERE id = ?`,
      )
      .get(runId) as RunRow | undefined;
    if (!row) throw new Error(`inspectRun: unknown run '${runId}'`);
    if (
      row.runtime_schema_version !== 'beaver.runtime/v1' ||
      row.execution_id === null ||
      row.workflow_version_id === null ||
      row.ir_hash === null
    ) {
      throw new Error(`inspectRun: run '${runId}' has no complete v1 runtime identity`);
    }

    const catalogs = readCatalogs(db, runId);
    const routes = readRoutes(db, runId);
    const nodes = readNodes(db, runId);
    const attempts = readAttempts(db, runId);
    const invocations = readInvocations(db, runId);
    const invocationSnapshots = readInvocationSnapshots(db, runId);
    const prompts = readPrompts(db, runId);
    const contexts = readContexts(db, runId);
    const evidenceBundles = readEvidenceBundles(db, runId);
    const verificationResults = readVerificationResults(db, runId);
    const reviewVerdicts = readReviewVerdicts(db, runId);
    const artifacts = readArtifacts(db, runId);
    const effects = readEffects(db, runId);
    const checkpoints = readCheckpoints(db, runId);
    const costs = readCosts(db, runId);
    const usageObservations = readUsageObservations(db, runId);
    const invocationCostReceipts = readInvocationCostReceipts(db, runId);
    const events = readEvents(db, runId);
    const causation = buildCausation({
      runId,
      routes,
      nodes,
      attempts,
      invocations,
      invocationSnapshots,
      prompts,
      contexts,
      evidenceBundles,
      verificationResults,
      reviewVerdicts,
      artifacts,
      effects,
      costs,
      usageObservations,
      invocationCostReceipts,
      events,
    });

    return deepFreeze({
      schemaVersion: 'beaver.run-inspection/v1',
      redaction: {
        policy: 'hashes-and-identifiers-only/v1',
        omitted: [
          'raw-goal',
          'raw-prompt',
          'raw-context',
          'actor-json',
          'provider-session',
          'external-effect-reference',
          'secret-bearing-json',
        ],
      },
      run: {
        runId: row.id,
        executionId: row.execution_id,
        workflowVersionId: row.workflow_version_id,
        irHash: row.ir_hash,
        status: row.status,
        parentRunId: row.parent_run_id,
        forkNodeKey: row.fork_node_key,
        goalDigest: sha256Id(row.goal),
        startedAt: row.started_at,
        endedAt: row.ended_at,
        leaseOwnerHash: nullableDigest(row.lease_owner),
        leaseEpoch: row.lease_epoch,
        leaseExpiresAt: row.lease_expires_at,
        cancellationRequestedAt: row.cancellation_requested_at,
        cancellationRequestedByHash: nullableDigest(row.cancellation_requested_by),
        cancellationReasonDigest: nullableDigest(row.cancellation_reason),
      },
      catalogs,
      routes,
      nodes,
      attempts,
      invocations,
      invocationSnapshots,
      prompts,
      contexts,
      evidenceBundles,
      verificationResults,
      reviewVerdicts,
      artifacts,
      effects,
      checkpoints,
      costs,
      usageObservations,
      invocationCostReceipts,
      costSummary: summarizeCosts(costs, usageObservations, invocationCostReceipts),
      events,
      causation,
    });
  });
}

export function canonicalRunInspection(inspection: RunInspection): string {
  return canonicalJson(inspection);
}

function readCatalogs(db: Db, runId: string): InspectionModelCatalog[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT catalog.id, catalog.schema_version, catalog.catalog_hash,
                       catalog.source, catalog.effective_at
       FROM route_sets AS route
       JOIN model_catalog_snapshots AS catalog ON catalog.id = route.catalog_snapshot_id
       WHERE route.run_id = ? ORDER BY catalog.id`,
    )
    .all(runId) as Array<{
    id: string;
    schema_version: string;
    catalog_hash: string;
    source: string;
    effective_at: string;
  }>;
  return rows.map((row) => ({
    catalogSnapshotId: row.id,
    schemaVersion: row.schema_version,
    catalogHash: row.catalog_hash,
    sourceDigest: sha256Id(row.source),
    effectiveAt: row.effective_at,
  }));
}

function readRoutes(db: Db, runId: string): InspectionRouteSet[] {
  const rows = db
    .prepare(
      `SELECT id, workflow_version_id, catalog_snapshot_id, policy_snapshot_hash,
              recommendation_id, approval_grant_id, route_hash, created_at
       FROM route_sets WHERE run_id = ? ORDER BY created_at, id`,
    )
    .all(runId) as Array<{
    id: string;
    workflow_version_id: string;
    catalog_snapshot_id: string;
    policy_snapshot_hash: string;
    recommendation_id: string;
    approval_grant_id: string | null;
    route_hash: string;
    created_at: string;
  }>;
  return rows.map((row) => ({
    routeSetId: row.id,
    workflowVersionId: row.workflow_version_id,
    catalogSnapshotId: row.catalog_snapshot_id,
    policySnapshotHash: row.policy_snapshot_hash,
    recommendationId: row.recommendation_id,
    approvalGrantId: row.approval_grant_id,
    routeHash: row.route_hash,
    createdAt: row.created_at,
  }));
}

function readNodes(db: Db, runId: string): InspectionNode[] {
  const rows = db
    .prepare(
      `SELECT id, node_key, node_index, kind, node_spec_hash, status,
              output_digest, failure_code
       FROM node_runs WHERE run_id = ? ORDER BY node_index, id`,
    )
    .all(runId) as Array<{
    id: string;
    node_key: string;
    node_index: number;
    kind: string;
    node_spec_hash: string;
    status: string;
    output_digest: string | null;
    failure_code: string | null;
  }>;
  return rows.map((row) => ({
    nodeRunId: row.id,
    nodeKey: row.node_key,
    nodeIndex: row.node_index,
    kind: row.kind,
    nodeSpecHash: row.node_spec_hash,
    status: row.status,
    outputDigest: row.output_digest,
    failureCode: row.failure_code,
  }));
}

function readAttempts(db: Db, runId: string): InspectionAttempt[] {
  const rows = db
    .prepare(
      `SELECT attempt.id, attempt.node_run_id, attempt.ordinal, attempt.idempotency_key,
              attempt.status, attempt.lease_epoch, attempt.recovery_count,
              attempt.result_digest, attempt.failure_code
       FROM node_attempts AS attempt
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE node.run_id = ? ORDER BY node.node_index, attempt.ordinal, attempt.id`,
    )
    .all(runId) as Array<{
    id: string;
    node_run_id: string;
    ordinal: number;
    idempotency_key: string;
    status: string;
    lease_epoch: number;
    recovery_count: number;
    result_digest: string | null;
    failure_code: string | null;
  }>;
  return rows.map((row) => ({
    attemptId: row.id,
    nodeRunId: row.node_run_id,
    ordinal: row.ordinal,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    leaseEpoch: row.lease_epoch,
    recoveryCount: row.recovery_count,
    resultDigest: row.result_digest,
    failureCode: row.failure_code,
  }));
}

function readInvocations(db: Db, runId: string): InspectionInvocation[] {
  const rows = db
    .prepare(
      `SELECT id, node_run_id, attempt_id, ordinal, status, requested_provider,
              requested_model, requested_profile_id, observed_provider, observed_model,
              route_set_id, request_digest, result_status, result_digest,
              provider_request_id, provider_session_id, prepared_at, started_at, completed_at
       FROM provider_invocations WHERE run_id = ? ORDER BY node_run_id, ordinal, id`,
    )
    .all(runId) as Array<{
    id: string;
    node_run_id: string;
    attempt_id: string;
    ordinal: number;
    status: string;
    requested_provider: string;
    requested_model: string;
    requested_profile_id: string;
    observed_provider: string | null;
    observed_model: string | null;
    route_set_id: string | null;
    request_digest: string;
    result_status: string | null;
    result_digest: string | null;
    provider_request_id: string | null;
    provider_session_id: string | null;
    prepared_at: string;
    started_at: string | null;
    completed_at: string | null;
  }>;
  return rows.map((row) => ({
    invocationId: row.id,
    nodeRunId: row.node_run_id,
    attemptId: row.attempt_id,
    ordinal: row.ordinal,
    status: row.status,
    requestedProvider: row.requested_provider,
    requestedModel: row.requested_model,
    requestedProfileId: row.requested_profile_id,
    observedProvider: row.observed_provider,
    observedModel: row.observed_model,
    routeSetId: row.route_set_id,
    requestDigest: row.request_digest,
    resultStatus: row.result_status,
    resultDigest: row.result_digest,
    providerRequestIdHash: nullableDigest(row.provider_request_id),
    providerSessionIdHash: nullableDigest(row.provider_session_id),
    preparedAt: row.prepared_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
  }));
}

function readInvocationSnapshots(db: Db, runId: string): InspectionInvocationSnapshot[] {
  const rows = db
    .prepare(
      `SELECT snapshot.invocation_id, snapshot.schema_version, snapshot.route_digest,
              snapshot.prompt_digest, snapshot.context_digest, snapshot.harness_digest,
              snapshot.policy_snapshot_hash, snapshot.system_prompt_digest,
              snapshot.user_prompt_digest, snapshot.snapshot_digest
       FROM invocation_snapshots AS snapshot
       JOIN provider_invocations AS invocation ON invocation.id = snapshot.invocation_id
       WHERE invocation.run_id = ? ORDER BY snapshot.invocation_id`,
    )
    .all(runId) as Array<{
    invocation_id: string;
    schema_version: string;
    route_digest: string;
    prompt_digest: string;
    context_digest: string;
    harness_digest: string;
    policy_snapshot_hash: string;
    system_prompt_digest: string;
    user_prompt_digest: string;
    snapshot_digest: string;
  }>;
  return rows.map((row) => ({
    invocationId: row.invocation_id,
    schemaVersion: row.schema_version,
    routeDigest: row.route_digest,
    promptDigest: row.prompt_digest,
    contextDigest: row.context_digest,
    harnessDigest: row.harness_digest,
    policySnapshotHash: row.policy_snapshot_hash,
    systemPromptDigest: row.system_prompt_digest,
    userPromptDigest: row.user_prompt_digest,
    snapshotDigest: row.snapshot_digest,
  }));
}

function readPrompts(db: Db, runId: string): InspectionPromptSnapshot[] {
  const rows = db
    .prepare(
      `SELECT prompt.id, prompt.invocation_id, prompt.schema_version, prompt.profile_id,
              prompt.preset_id, prompt.preset_version, prompt.manifest_hash,
              prompt.bundle_hash, prompt.delivery_hash, prompt.system_prompt_hash,
              prompt.user_prompt_hash
       FROM prompt_snapshots AS prompt
       JOIN provider_invocations AS invocation ON invocation.id = prompt.invocation_id
       WHERE invocation.run_id = ? ORDER BY prompt.invocation_id, prompt.id`,
    )
    .all(runId) as Array<{
    id: string;
    invocation_id: string;
    schema_version: string;
    profile_id: string;
    preset_id: string | null;
    preset_version: string | null;
    manifest_hash: string;
    bundle_hash: string;
    delivery_hash: string;
    system_prompt_hash: string;
    user_prompt_hash: string;
  }>;
  const components = db.prepare(
    `SELECT component.position, component.component_id, component.source_kind,
              component.trust, component.component_hash
       FROM prompt_snapshot_components AS component
       WHERE component.prompt_snapshot_id = ? ORDER BY component.position`,
  );
  return rows.map((row) => ({
    promptSnapshotId: row.id,
    invocationId: row.invocation_id,
    schemaVersion: row.schema_version,
    profileId: row.profile_id,
    presetId: row.preset_id,
    presetVersion: row.preset_version,
    manifestHash: row.manifest_hash,
    bundleHash: row.bundle_hash,
    deliveryHash: row.delivery_hash,
    systemPromptHash: row.system_prompt_hash,
    userPromptHash: row.user_prompt_hash,
    components: (
      components.all(row.id) as Array<{
        position: number;
        component_id: string;
        source_kind: string;
        trust: 'trusted-instruction' | 'untrusted-data';
        component_hash: string;
      }>
    ).map((component) => ({
      position: component.position,
      componentId: component.component_id,
      sourceKind: component.source_kind,
      trust: component.trust,
      componentHash: component.component_hash,
    })),
  }));
}

function readContexts(db: Db, runId: string): InspectionContextManifest[] {
  const rows = db
    .prepare(
      `SELECT context.id, context.invocation_id, context.schema_version,
              context.manifest_hash, context.total_byte_length
       FROM context_manifests AS context
       JOIN provider_invocations AS invocation ON invocation.id = context.invocation_id
       WHERE invocation.run_id = ? ORDER BY context.invocation_id, context.id`,
    )
    .all(runId) as Array<{
    id: string;
    invocation_id: string;
    schema_version: string;
    manifest_hash: string;
    total_byte_length: number;
  }>;
  return rows.map((row) => ({
    contextManifestId: row.id,
    invocationId: row.invocation_id,
    schemaVersion: row.schema_version,
    manifestHash: row.manifest_hash,
    totalByteLength: row.total_byte_length,
  }));
}

function readEvidenceBundles(db: Db, runId: string): InspectionEvidenceBundle[] {
  const rows = db
    .prepare(
      `SELECT id, bundle_hash, analyzer_version, node_run_id, node_key, attempt_id,
              attempt_ordinal, attempt_lease_epoch, workspace_id, workspace_generation,
              workspace_record_hash, base_commit, base_tree, head_commit, head_tree,
              evidence_subject_hash, verification_policy_hash, change_manifest_hash,
              provider_provenance_hash, artifact_manifest_hash,
              integration_snapshot_hash, verdict
       FROM evidence_bundles WHERE run_id = ? ORDER BY node_run_id, attempt_ordinal, id`,
    )
    .all(runId) as Array<{
    id: string;
    bundle_hash: string;
    analyzer_version: string;
    node_run_id: string;
    node_key: string;
    attempt_id: string;
    attempt_ordinal: number;
    attempt_lease_epoch: number;
    workspace_id: string;
    workspace_generation: number;
    workspace_record_hash: string;
    base_commit: string;
    base_tree: string;
    head_commit: string;
    head_tree: string;
    evidence_subject_hash: string;
    verification_policy_hash: string;
    change_manifest_hash: string;
    provider_provenance_hash: string;
    artifact_manifest_hash: string;
    integration_snapshot_hash: string | null;
    verdict: 'pass' | 'fail' | 'inconclusive';
  }>;
  return rows.map((row) => ({
    evidenceBundleId: row.id,
    bundleHash: row.bundle_hash,
    analyzerVersion: row.analyzer_version,
    nodeRunId: row.node_run_id,
    nodeKey: row.node_key,
    attemptId: row.attempt_id,
    attemptOrdinal: row.attempt_ordinal,
    attemptLeaseEpoch: row.attempt_lease_epoch,
    workspaceId: row.workspace_id,
    workspaceGeneration: row.workspace_generation,
    workspaceRecordHash: row.workspace_record_hash,
    baseCommit: row.base_commit,
    baseTree: row.base_tree,
    headCommit: row.head_commit,
    headTree: row.head_tree,
    evidenceSubjectHash: row.evidence_subject_hash,
    verificationPolicyHash: row.verification_policy_hash,
    changeManifestHash: row.change_manifest_hash,
    providerProvenanceHash: row.provider_provenance_hash,
    artifactManifestHash: row.artifact_manifest_hash,
    integrationSnapshotHash: row.integration_snapshot_hash,
    verdict: row.verdict,
  }));
}

function readVerificationResults(db: Db, runId: string): InspectionVerificationResult[] {
  const rows = db
    .prepare(
      `SELECT result.id, result.evidence_bundle_id, result.obligation_id,
              result.evidence_kind, result.verdict, result.result_hash
       FROM verification_results AS result
       JOIN evidence_bundles AS bundle ON bundle.id = result.evidence_bundle_id
       WHERE bundle.run_id = ?
       ORDER BY result.evidence_bundle_id, result.obligation_id, result.id`,
    )
    .all(runId) as Array<{
    id: string;
    evidence_bundle_id: string;
    obligation_id: string;
    evidence_kind: 'command' | 'artifact' | 'evaluator';
    verdict: 'pass' | 'fail' | 'inconclusive';
    result_hash: string;
  }>;
  return rows.map((row) => ({
    verificationResultId: row.id,
    evidenceBundleId: row.evidence_bundle_id,
    obligationId: row.obligation_id,
    evidenceKind: row.evidence_kind,
    verdict: row.verdict,
    resultHash: row.result_hash,
  }));
}

function readReviewVerdicts(db: Db, runId: string): InspectionReviewVerdict[] {
  const rows = db
    .prepare(
      `SELECT review.id, review.evidence_bundle_id, review.evaluation_id,
              review.obligation_id, review.provider_invocation_id,
              review.invocation_snapshot_hash, review.verdict, review.result_hash
       FROM review_verdicts AS review
       JOIN evidence_bundles AS bundle ON bundle.id = review.evidence_bundle_id
       WHERE bundle.run_id = ?
       ORDER BY review.evidence_bundle_id, review.evaluation_id, review.id`,
    )
    .all(runId) as Array<{
    id: string;
    evidence_bundle_id: string;
    evaluation_id: string;
    obligation_id: string;
    provider_invocation_id: string;
    invocation_snapshot_hash: string;
    verdict: 'pass' | 'fail' | 'inconclusive';
    result_hash: string;
  }>;
  return rows.map((row) => ({
    reviewVerdictId: row.id,
    evidenceBundleId: row.evidence_bundle_id,
    evaluationId: row.evaluation_id,
    obligationId: row.obligation_id,
    providerInvocationId: row.provider_invocation_id,
    invocationSnapshotHash: row.invocation_snapshot_hash,
    verdict: row.verdict,
    resultHash: row.result_hash,
  }));
}

function readArtifacts(db: Db, runId: string): InspectionArtifact[] {
  const rows = db
    .prepare(
      `SELECT artifact.id, artifact.attempt_id, artifact.workspace_id,
              artifact.workspace_generation, artifact.workspace_record_hash,
              artifact.artifact_id, artifact.artifact_kind, artifact.producer_kind,
              artifact.content_hash, artifact.byte_length, artifact.observed_realpath_hash,
              artifact.collector_id, artifact.collector_version,
              artifact.collector_attestation_hash, artifact.retention_class
       FROM artifact_provenance AS artifact
       JOIN node_attempts AS attempt ON attempt.id = artifact.attempt_id
       JOIN node_runs AS node ON node.id = attempt.node_run_id
       WHERE node.run_id = ? ORDER BY artifact.attempt_id, artifact.artifact_id, artifact.id`,
    )
    .all(runId) as Array<{
    id: string;
    attempt_id: string;
    workspace_id: string;
    workspace_generation: number;
    workspace_record_hash: string;
    artifact_id: string;
    artifact_kind: string;
    producer_kind: string;
    content_hash: string;
    byte_length: number;
    observed_realpath_hash: string | null;
    collector_id: string;
    collector_version: string;
    collector_attestation_hash: string;
    retention_class: string;
  }>;
  return rows.map((row) => ({
    provenanceId: row.id,
    attemptId: row.attempt_id,
    workspaceId: row.workspace_id,
    workspaceGeneration: row.workspace_generation,
    workspaceRecordHash: row.workspace_record_hash,
    artifactId: row.artifact_id,
    artifactKind: row.artifact_kind,
    producerKind: row.producer_kind,
    contentHash: row.content_hash,
    byteLength: row.byte_length,
    observedRealpathHash: row.observed_realpath_hash,
    collectorId: row.collector_id,
    collectorVersion: row.collector_version,
    collectorAttestationHash: row.collector_attestation_hash,
    retentionClass: row.retention_class,
  }));
}

function readEffects(db: Db, runId: string): InspectionEffect[] {
  const rows = db
    .prepare(
      `SELECT id, node_run_id, attempt_id, invocation_id, effect_key, kind, status,
              request_digest, policy_snapshot_hash, lease_epoch, capability_lease_id,
              capability_lease_generation, guard_decision_id, approval_grant_id,
              external_id, result_digest, reconciliation_json, uncertainty_reason,
              parent_effect_id
       FROM effect_receipts WHERE run_id = ? ORDER BY prepared_at, id`,
    )
    .all(runId) as Array<{
    id: string;
    node_run_id: string;
    attempt_id: string;
    invocation_id: string | null;
    effect_key: string;
    kind: string;
    status: string;
    request_digest: string;
    policy_snapshot_hash: string;
    lease_epoch: number;
    capability_lease_id: string | null;
    capability_lease_generation: number | null;
    guard_decision_id: string | null;
    approval_grant_id: string | null;
    external_id: string | null;
    result_digest: string | null;
    reconciliation_json: string | null;
    uncertainty_reason: string | null;
    parent_effect_id: string | null;
  }>;
  return rows.map((row) => ({
    effectId: row.id,
    nodeRunId: row.node_run_id,
    attemptId: row.attempt_id,
    invocationId: row.invocation_id,
    effectKey: row.effect_key,
    kind: row.kind,
    status: row.status,
    requestDigest: row.request_digest,
    policySnapshotHash: row.policy_snapshot_hash,
    leaseEpoch: row.lease_epoch,
    capabilityLeaseId: row.capability_lease_id,
    capabilityLeaseGeneration: row.capability_lease_generation,
    guardDecisionId: row.guard_decision_id,
    approvalGrantId: row.approval_grant_id,
    externalIdHash: nullableDigest(row.external_id),
    resultDigest: row.result_digest,
    reconciliationDigest: nullableDigest(row.reconciliation_json),
    uncertaintyReasonDigest: nullableDigest(row.uncertainty_reason),
    parentEffectId: row.parent_effect_id,
  }));
}

function readCheckpoints(db: Db, runId: string): InspectionCheckpoint[] {
  const rows = db
    .prepare(
      `SELECT id, kind, lifecycle_state, owner_kind, owner_id, node_run_id, effect_id,
              generation, payload_digest, prompt_hash, decision_json,
              approved_snapshot_hash, approval_grant_id
       FROM checkpoints
       WHERE run_id = ? AND runtime_schema_version = 'beaver.runtime/v1'
       ORDER BY generation, id`,
    )
    .all(runId) as Array<{
    id: string;
    kind: string;
    lifecycle_state: 'OPEN' | 'DECIDED' | 'EXPIRED' | 'CANCELLED';
    owner_kind: 'run' | 'node' | 'effect';
    owner_id: string;
    node_run_id: string | null;
    effect_id: string | null;
    generation: number;
    payload_digest: string;
    prompt_hash: string;
    decision_json: string | null;
    approved_snapshot_hash: string | null;
    approval_grant_id: string | null;
  }>;
  return rows.map((row) => ({
    checkpointId: row.id,
    kind: row.kind,
    lifecycleState: row.lifecycle_state,
    ownerKind: row.owner_kind,
    ownerId: row.owner_id,
    nodeRunId: row.node_run_id,
    effectId: row.effect_id,
    generation: row.generation,
    payloadDigest: row.payload_digest,
    promptHash: row.prompt_hash,
    decisionDigest: nullableDigest(row.decision_json),
    approvedSnapshotHash: row.approved_snapshot_hash,
    approvalGrantId: row.approval_grant_id,
  }));
}

function readCosts(db: Db, runId: string): InspectionCostObservation[] {
  const receipts = db
    .prepare(
      `SELECT id, agent_id, task_id, provider, model, tokens_in, tokens_out, usd, ts
       FROM costs WHERE run_id = ? ORDER BY id`,
    )
    .all(runId) as Array<{
    id: number;
    agent_id: string | null;
    task_id: string | null;
    provider: string;
    model: string;
    tokens_in: number;
    tokens_out: number;
    usd: number;
    ts: string;
  }>;
  const ticks = db
    .prepare(
      `SELECT id, provider, model, tokens_in, tokens_out, usd, ts
       FROM cost_ticks WHERE run_id = ? ORDER BY id`,
    )
    .all(runId) as Array<{
    id: number;
    provider: string;
    model: string;
    tokens_in: number;
    tokens_out: number;
    usd: number;
    ts: string;
  }>;
  return [
    ...receipts.map((row) => ({
      observationId: `cost:${row.id}`,
      source: 'cost' as const,
      agentId: row.agent_id,
      taskId: row.task_id,
      provider: row.provider,
      model: row.model,
      tokensIn: row.tokens_in,
      tokensOut: row.tokens_out,
      usd: row.usd,
      observedAt: row.ts,
    })),
    ...ticks.map((row) => ({
      observationId: `cost-tick:${row.id}`,
      source: 'cost-tick' as const,
      agentId: null,
      taskId: null,
      provider: row.provider,
      model: row.model,
      tokensIn: row.tokens_in,
      tokensOut: row.tokens_out,
      usd: row.usd,
      observedAt: row.ts,
    })),
  ].sort((left, right) => left.observationId.localeCompare(right.observationId));
}

function readUsageObservations(db: Db, runId: string): InspectionUsageObservation[] {
  const rows = db
    .prepare(
      `SELECT id, invocation_id, node_run_id, attempt_id, provider_request_id,
              observed_provider, observed_model, invocation_status,
              provider_result_status, result_digest, result_artifact_ref,
              authority, collection_method, source_id, source_version,
              input_tokens, output_tokens, cache_read_input_tokens,
              cache_write_input_tokens, observation_digest, observed_at
       FROM usage_observations WHERE run_id = ? ORDER BY observed_at, id`,
    )
    .all(runId) as Array<{
    id: string;
    invocation_id: string;
    node_run_id: string;
    attempt_id: string;
    provider_request_id: string | null;
    observed_provider: string;
    observed_model: string;
    invocation_status: 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'UNCERTAIN';
    provider_result_status: string;
    result_digest: string;
    result_artifact_ref: string | null;
    authority: 'authoritative' | 'provider-estimated' | 'local-estimated' | 'unavailable';
    collection_method: 'inline-response' | 'provider-request-query' | 'unreconciled';
    source_id: string;
    source_version: string;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_read_input_tokens: number | null;
    cache_write_input_tokens: number | null;
    observation_digest: string;
    observed_at: string;
  }>;
  return rows.map((row) => ({
    usageObservationId: row.id,
    invocationId: row.invocation_id,
    nodeRunId: row.node_run_id,
    attemptId: row.attempt_id,
    providerRequestIdHash: nullableDigest(row.provider_request_id),
    observedProvider: row.observed_provider,
    observedModel: row.observed_model,
    invocationStatus: row.invocation_status,
    providerResultStatus: row.provider_result_status,
    resultDigest: row.result_digest,
    resultArtifactRefHash: nullableDigest(row.result_artifact_ref),
    authority: row.authority,
    collectionMethod: row.collection_method,
    sourceId: row.source_id,
    sourceVersion: row.source_version,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadInputTokens: row.cache_read_input_tokens,
    cacheWriteInputTokens: row.cache_write_input_tokens,
    observationDigest: row.observation_digest,
    observedAt: row.observed_at,
  }));
}

function readInvocationCostReceipts(db: Db, runId: string): InspectionInvocationCostReceipt[] {
  const rows = db
    .prepare(
      `SELECT id, usage_observation_id, invocation_id, node_run_id, attempt_id,
              rate_kind, rate_source, rate_version, rate_effective_at,
              rate_snapshot_hash, input_tokens, output_tokens,
              cache_read_input_tokens, cache_write_input_tokens, total_usd,
              receipt_digest, created_at
       FROM invocation_cost_receipts WHERE run_id = ? ORDER BY created_at, id`,
    )
    .all(runId) as Array<{
    id: string;
    usage_observation_id: string;
    invocation_id: string;
    node_run_id: string;
    attempt_id: string;
    rate_kind: 'token-rate' | 'provider-reported';
    rate_source: string;
    rate_version: string;
    rate_effective_at: string;
    rate_snapshot_hash: string;
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens: number;
    cache_write_input_tokens: number;
    total_usd: number;
    receipt_digest: string;
    created_at: string;
  }>;
  return rows.map((row) => ({
    costReceiptId: row.id,
    usageObservationId: row.usage_observation_id,
    invocationId: row.invocation_id,
    nodeRunId: row.node_run_id,
    attemptId: row.attempt_id,
    rateKind: row.rate_kind,
    rateSource: row.rate_source,
    rateVersion: row.rate_version,
    rateEffectiveAt: row.rate_effective_at,
    rateSnapshotHash: row.rate_snapshot_hash,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadInputTokens: row.cache_read_input_tokens,
    cacheWriteInputTokens: row.cache_write_input_tokens,
    totalUsd: row.total_usd,
    receiptDigest: row.receipt_digest,
    createdAt: row.created_at,
  }));
}

function readEvents(db: Db, runId: string): InspectionEvent[] {
  return listWorkflowEventsSince(db, runId, 0).map((event) => ({
    eventId: event.id,
    type: event.type,
    occurredAt: event.occurredAt,
    source: event.source,
    nodeRunId: event.node?.nodeRunId ?? null,
    attemptId: event.node?.attemptId ?? null,
    correlation: event.correlation,
    payloadDigest: sha256Id(canonicalJson(event.payload)),
  }));
}

function summarizeCosts(
  costs: readonly InspectionCostObservation[],
  usage: readonly InspectionUsageObservation[],
  invocationCosts: readonly InspectionInvocationCostReceipt[],
): InspectionCostSummary {
  const summary = {
    receiptCount: 0,
    receiptTokensIn: 0,
    receiptTokensOut: 0,
    receiptUsd: 0,
    tickCount: 0,
    tickTokensIn: 0,
    tickTokensOut: 0,
    tickUsd: 0,
    usageObservationCount: usage.length,
    unavailableUsageCount: usage.filter((observation) => observation.authority === 'unavailable')
      .length,
    invocationCostReceiptCount: invocationCosts.length,
    invocationCostUsd: invocationCosts.reduce((total, receipt) => total + receipt.totalUsd, 0),
  };
  for (const cost of costs) {
    if (cost.source === 'cost') {
      summary.receiptCount += 1;
      summary.receiptTokensIn += cost.tokensIn;
      summary.receiptTokensOut += cost.tokensOut;
      summary.receiptUsd += cost.usd;
    } else {
      summary.tickCount += 1;
      summary.tickTokensIn += cost.tokensIn;
      summary.tickTokensOut += cost.tokensOut;
      summary.tickUsd += cost.usd;
    }
  }
  return summary;
}

function buildCausation(input: {
  runId: string;
  routes: readonly InspectionRouteSet[];
  nodes: readonly InspectionNode[];
  attempts: readonly InspectionAttempt[];
  invocations: readonly InspectionInvocation[];
  invocationSnapshots: readonly InspectionInvocationSnapshot[];
  prompts: readonly InspectionPromptSnapshot[];
  contexts: readonly InspectionContextManifest[];
  evidenceBundles: readonly InspectionEvidenceBundle[];
  verificationResults: readonly InspectionVerificationResult[];
  reviewVerdicts: readonly InspectionReviewVerdict[];
  artifacts: readonly InspectionArtifact[];
  effects: readonly InspectionEffect[];
  costs: readonly InspectionCostObservation[];
  usageObservations: readonly InspectionUsageObservation[];
  invocationCostReceipts: readonly InspectionInvocationCostReceipt[];
  events: readonly InspectionEvent[];
}): InspectionCausalLink[] {
  const links: InspectionCausalLink[] = [];
  const add = (
    kind: InspectionCausalLink['kind'],
    fromId: string | null,
    toId: string | null,
  ): void => {
    if (fromId !== null && toId !== null) links.push({ kind, fromId, toId });
  };
  for (const route of input.routes) {
    add('run-route', input.runId, route.routeSetId);
    add('catalog-route', route.catalogSnapshotId, route.routeSetId);
    add('approval-route', route.approvalGrantId, route.routeSetId);
  }
  for (const attempt of input.attempts) add('node-attempt', attempt.nodeRunId, attempt.attemptId);
  for (const invocation of input.invocations) {
    add('node-invocation', invocation.nodeRunId, invocation.invocationId);
    add('attempt-invocation', invocation.attemptId, invocation.invocationId);
    add('route-invocation', invocation.routeSetId, invocation.invocationId);
  }
  for (const snapshot of input.invocationSnapshots) {
    add('invocation-snapshot', snapshot.invocationId, snapshot.snapshotDigest);
  }
  for (const prompt of input.prompts)
    add('invocation-prompt', prompt.invocationId, prompt.promptSnapshotId);
  for (const context of input.contexts) {
    add('invocation-context', context.invocationId, context.contextManifestId);
  }
  for (const bundle of input.evidenceBundles) {
    add('attempt-evidence', bundle.attemptId, bundle.evidenceBundleId);
  }
  for (const result of input.verificationResults) {
    add('bundle-verification', result.evidenceBundleId, result.verificationResultId);
  }
  for (const review of input.reviewVerdicts) {
    add('bundle-review', review.evidenceBundleId, review.reviewVerdictId);
    add('invocation-review', review.providerInvocationId, review.reviewVerdictId);
  }
  for (const artifact of input.artifacts) {
    add('attempt-artifact', artifact.attemptId, artifact.provenanceId);
  }
  for (const effect of input.effects) {
    add('attempt-effect', effect.attemptId, effect.effectId);
    add('invocation-effect', effect.invocationId, effect.effectId);
    add('guard-effect', effect.guardDecisionId, effect.effectId);
    add('approval-effect', effect.approvalGrantId, effect.effectId);
    add('parent-effect', effect.parentEffectId, effect.effectId);
  }
  for (const cost of input.costs) add('run-cost', input.runId, cost.observationId);
  for (const usage of input.usageObservations) {
    add('invocation-usage', usage.invocationId, usage.usageObservationId);
  }
  for (const receipt of input.invocationCostReceipts) {
    add('usage-cost', receipt.usageObservationId, receipt.costReceiptId);
  }
  for (const event of input.events) {
    const eventId = `event:${event.eventId}`;
    add('event-node', eventId, event.nodeRunId);
    add('event-attempt', eventId, event.attemptId);
    add('event-route', eventId, event.correlation.routeSetId ?? null);
    add('event-prompt', eventId, event.correlation.promptManifestId ?? null);
    add('event-context', eventId, event.correlation.contextManifestId ?? null);
    add('event-evidence', eventId, event.correlation.evidenceBundleId ?? null);
    add('event-checkpoint', eventId, event.correlation.checkpointId ?? null);
    add('event-effect', eventId, event.correlation.effectKey ?? null);
    if (event.correlation.causationEventId !== undefined) {
      add('event-causation', `event:${event.correlation.causationEventId}`, eventId);
    }
  }
  const unique = new Map<string, InspectionCausalLink>();
  for (const link of links) unique.set(`${link.kind}\0${link.fromId}\0${link.toId}`, link);
  return [...unique.values()].sort(
    (left, right) =>
      left.kind.localeCompare(right.kind) ||
      left.fromId.localeCompare(right.fromId) ||
      left.toId.localeCompare(right.toId),
  );
}

function nullableDigest(value: string | null): string | null {
  return value === null ? null : sha256Id(value);
}
