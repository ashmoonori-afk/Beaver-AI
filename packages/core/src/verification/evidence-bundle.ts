import { posix } from 'node:path';

import { z } from 'zod';

import { canonicalJson, deepFreeze, sha256Id } from '../workflow/canonical-json.js';
import {
  Sha256IdSchema,
  WorkflowNodeKeySchema,
  WorkflowProofObligationSchema,
  WorkflowReferenceSchema,
  type WorkflowProofObligation,
} from '../workflow/schema.js';

export const EVIDENCE_BUNDLE_SCHEMA_VERSION = 'beaver.evidence-bundle/v1' as const;
export const EVIDENCE_ANALYZER_VERSION = 'beaver.evidence-analyzer/1' as const;
export const EVIDENCE_SUBJECT_SCHEMA_VERSION = 'beaver.evidence-subject/v1' as const;
export const EVALUATOR_SUBJECT_SCHEMA_VERSION = 'beaver.evaluator-subject/v1' as const;
export const EVALUATOR_SNAPSHOT_SCHEMA_VERSION = 'beaver.evaluator-snapshot/v1' as const;
export const WORKSPACE_IDENTITY_SCHEMA_VERSION = 'beaver.workspace-identity/v1' as const;
export const GIT_SNAPSHOT_SCHEMA_VERSION = 'beaver.git-snapshot/v1' as const;
export const OBLIGATIONS_SCHEMA_VERSION = 'beaver.proof-obligations/v1' as const;
export const VERIFICATION_POLICY_SCHEMA_VERSION = 'beaver.verification-policy/v1' as const;
export const COMMAND_SPEC_SCHEMA_VERSION = 'beaver.command-spec/v1' as const;
export const PATH_POLICY_SCHEMA_VERSION = 'beaver.path-policy/v1' as const;
export const CHANGE_MANIFEST_SCHEMA_VERSION = 'beaver.change-manifest/v1' as const;
export const COLLECTOR_ATTESTATION_SCHEMA_VERSION = 'beaver.collector-attestation/v1' as const;
export const ARTIFACT_MANIFEST_SCHEMA_VERSION = 'beaver.artifact-manifest/v1' as const;
export const PROVIDER_PROVENANCE_SCHEMA_VERSION = 'beaver.provider-provenance/v1' as const;
export const INTEGRATION_SNAPSHOT_SCHEMA_VERSION = 'beaver.integration-snapshot/v1' as const;
export const NOT_APPLICABLE_SCHEMA_VERSION = 'beaver.not-applicable/v1' as const;

const SafeIntegerSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const PositiveIntegerSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const GitOidSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);

const ExportRelativePathSchema = z
  .string()
  .min(1)
  .max(32_768)
  .superRefine((value, context) => {
    if (!isExportSafeRelativePath(value)) {
      context.addIssue({
        code: 'custom',
        message: 'path must be a normalized, export-safe POSIX workspace-relative path',
      });
    }
  });

const ArtifactRelativePathSchema = ExportRelativePathSchema.refine((value) => value !== '.', {
  message: 'artifact path must identify a workspace entry, not the workspace root',
});

const ExportGlobSchema = z
  .string()
  .min(1)
  .max(4_096)
  .superRefine((value, context) => {
    if (!isSafeExportGlob(value)) {
      context.addIssue({
        code: 'custom',
        message: 'glob must be a safe POSIX workspace-relative pattern',
      });
    }
  });

export const WorkspaceIdentityManifestSchema = z.strictObject({
  schemaVersion: z.literal(WORKSPACE_IDENTITY_SCHEMA_VERSION),
  workspaceId: WorkflowReferenceSchema,
  generation: PositiveIntegerSchema,
  pathFlavor: z.enum(['posix', 'win32']),
  /** SHA-256 of the persisted, trusted worktree realpath. The path itself is not exported. */
  rootRealpathHash: Sha256IdSchema,
});
export type WorkspaceIdentityManifest = z.infer<typeof WorkspaceIdentityManifestSchema>;

export const WorkspaceIdentitySchema = z.strictObject({
  manifest: WorkspaceIdentityManifestSchema,
  recordHash: Sha256IdSchema,
});
export type WorkspaceIdentity = z.infer<typeof WorkspaceIdentitySchema>;

export const GitObjectSnapshotSchema = z.strictObject({
  commit: GitOidSchema,
  tree: GitOidSchema,
});
export type GitObjectSnapshot = z.infer<typeof GitObjectSnapshotSchema>;

export const GitSnapshotManifestSchema = z.strictObject({
  schemaVersion: z.literal(GIT_SNAPSHOT_SCHEMA_VERSION),
  base: GitObjectSnapshotSchema,
  head: GitObjectSnapshotSchema,
});
export type GitSnapshotManifest = z.infer<typeof GitSnapshotManifestSchema>;

export const GitSnapshotSchema = z.strictObject({
  manifest: GitSnapshotManifestSchema,
  snapshotHash: Sha256IdSchema,
});
export type GitSnapshot = z.infer<typeof GitSnapshotSchema>;

export const AttemptWorkspaceIdentitySchema = z.strictObject({
  workflowVersionId: WorkflowReferenceSchema,
  irHash: Sha256IdSchema,
  runId: WorkflowReferenceSchema,
  executionId: WorkflowReferenceSchema,
  nodeRunId: WorkflowReferenceSchema,
  nodeKey: WorkflowNodeKeySchema,
  nodeSpecHash: Sha256IdSchema,
  obligationsHash: Sha256IdSchema,
  policySnapshotHash: Sha256IdSchema,
  attemptId: WorkflowReferenceSchema,
  attemptOrdinal: PositiveIntegerSchema,
  attemptIdempotencyKey: WorkflowReferenceSchema,
  attemptLeaseEpoch: PositiveIntegerSchema,
  workspace: WorkspaceIdentitySchema,
  gitSnapshot: GitSnapshotSchema,
});
export type AttemptWorkspaceIdentity = z.infer<typeof AttemptWorkspaceIdentitySchema>;

export const CommandPolicySpecManifestSchema = z.strictObject({
  schemaVersion: z.literal(COMMAND_SPEC_SCHEMA_VERSION),
  commandPolicyId: WorkflowReferenceSchema,
  argv: z.array(z.string().min(1).max(32_768)).min(1).max(1_024),
  cwd: ExportRelativePathSchema,
  timeoutMs: PositiveIntegerSchema,
  outputCapBytes: PositiveIntegerSchema,
});
export type CommandPolicySpecManifest = z.infer<typeof CommandPolicySpecManifestSchema>;

export const CommandPolicySpecSchema = z.strictObject({
  manifest: CommandPolicySpecManifestSchema,
  resolvedSpecHash: Sha256IdSchema,
});
export type CommandPolicySpec = z.infer<typeof CommandPolicySpecSchema>;

export const PathPolicySpecManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(PATH_POLICY_SCHEMA_VERSION),
    pathPolicyId: WorkflowReferenceSchema,
    allowedGlobs: z.array(ExportGlobSchema).min(1).max(256),
    minArtifacts: SafeIntegerSchema,
    maxArtifacts: PositiveIntegerSchema,
  })
  .superRefine((value, context) => {
    if (value.maxArtifacts < value.minArtifacts) {
      context.addIssue({
        code: 'custom',
        path: ['maxArtifacts'],
        message: 'maxArtifacts must be greater than or equal to minArtifacts',
      });
    }
    addDuplicateIssues(value.allowedGlobs, context, ['allowedGlobs'], 'allowed glob');
  });
export type PathPolicySpecManifest = z.infer<typeof PathPolicySpecManifestSchema>;

export const PathPolicySpecSchema = z.strictObject({
  manifest: PathPolicySpecManifestSchema,
  resolvedSpecHash: Sha256IdSchema,
});
export type PathPolicySpec = z.infer<typeof PathPolicySpecSchema>;

export const VerificationPolicyManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(VERIFICATION_POLICY_SCHEMA_VERSION),
    policyId: WorkflowReferenceSchema,
    policyVersion: WorkflowReferenceSchema,
    commands: z.array(CommandPolicySpecSchema).max(10_000),
    paths: z.array(PathPolicySpecSchema).max(10_000),
  })
  .superRefine((value, context) => {
    addDuplicateIssues(
      value.commands.map((entry) => entry.manifest.commandPolicyId),
      context,
      ['commands'],
      'command policy id',
    );
    addDuplicateIssues(
      value.paths.map((entry) => entry.manifest.pathPolicyId),
      context,
      ['paths'],
      'path policy id',
    );
  });
export type VerificationPolicyManifest = z.infer<typeof VerificationPolicyManifestSchema>;

export const VerificationPolicySnapshotSchema = z.strictObject({
  manifest: VerificationPolicyManifestSchema,
  snapshotHash: Sha256IdSchema,
});
export type VerificationPolicySnapshot = z.infer<typeof VerificationPolicySnapshotSchema>;

const ChangePathsSchema = z
  .array(ArtifactRelativePathSchema)
  .max(100_000)
  .superRefine((value, context) => addDuplicateIssues(value, context, [], 'change path'));

export const ChangeManifestContentSchema = z.strictObject({
  schemaVersion: z.literal(CHANGE_MANIFEST_SCHEMA_VERSION),
  change: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('diff'),
      diffArtifactId: WorkflowReferenceSchema,
      diffHash: Sha256IdSchema,
      diffByteLength: SafeIntegerSchema,
    }),
    z.strictObject({
      kind: z.literal('no-diff'),
      reasonCode: z.enum(['verified-no-op', 'metadata-only', 'control-node']),
    }),
  ]),
  changedPaths: ChangePathsSchema,
  untrackedPaths: ChangePathsSchema,
  outOfPolicyPaths: ChangePathsSchema,
});
export type ChangeManifestContent = z.infer<typeof ChangeManifestContentSchema>;

export const ChangeManifestSchema = ChangeManifestContentSchema.extend({
  manifestHash: Sha256IdSchema,
});
export type ChangeManifest = z.infer<typeof ChangeManifestSchema>;

export const CollectorAttestationManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(COLLECTOR_ATTESTATION_SCHEMA_VERSION),
    collectorId: WorkflowReferenceSchema,
    collectorVersion: WorkflowReferenceSchema,
    sourceKind: z.enum([
      'workspace-collector',
      'command-runner',
      'provider',
      'evaluator',
      'git-diff',
      'integration',
    ]),
    workspaceId: WorkflowReferenceSchema,
    workspaceGeneration: PositiveIntegerSchema,
    workspaceRecordHash: Sha256IdSchema,
    artifactId: WorkflowReferenceSchema,
    relativePath: ArtifactRelativePathSchema.nullable(),
    observedRealpathHash: Sha256IdSchema.nullable(),
    contentHash: Sha256IdSchema,
    byteLength: SafeIntegerSchema,
  })
  .superRefine((value, context) => {
    if ((value.relativePath === null) !== (value.observedRealpathHash === null)) {
      context.addIssue({
        code: 'custom',
        message:
          'relativePath and observedRealpathHash must either both be present or both be null',
      });
    }
    if (value.sourceKind === 'workspace-collector' && value.relativePath === null) {
      context.addIssue({
        code: 'custom',
        path: ['relativePath'],
        message: 'workspace-collected artifacts require an export-safe relativePath',
      });
    }
  });
export type CollectorAttestationManifest = z.infer<typeof CollectorAttestationManifestSchema>;

export const CollectorAttestationSchema = z.strictObject({
  manifest: CollectorAttestationManifestSchema,
  attestationHash: Sha256IdSchema,
});
export type CollectorAttestation = z.infer<typeof CollectorAttestationSchema>;

export const ArtifactManifestEntrySchema = z.strictObject({
  artifactId: WorkflowReferenceSchema,
  artifactKind: WorkflowReferenceSchema,
  producerKind: z.enum([
    'workspace-collector',
    'command-runner',
    'provider',
    'evaluator',
    'git-diff',
    'integration',
  ]),
  contentHash: Sha256IdSchema,
  byteLength: SafeIntegerSchema,
  relativePath: ArtifactRelativePathSchema.nullable(),
  collector: CollectorAttestationSchema,
});
export type ArtifactManifestEntry = z.infer<typeof ArtifactManifestEntrySchema>;

export const ArtifactManifestContentSchema = z
  .strictObject({
    schemaVersion: z.literal(ARTIFACT_MANIFEST_SCHEMA_VERSION),
    entries: z.array(ArtifactManifestEntrySchema).max(100_000),
  })
  .superRefine((value, context) => {
    addDuplicateIssues(
      value.entries.map((entry) => entry.artifactId),
      context,
      ['entries'],
      'artifact id',
    );
  });
export type ArtifactManifestContent = z.infer<typeof ArtifactManifestContentSchema>;

export const ArtifactManifestSchema = ArtifactManifestContentSchema.extend({
  manifestHash: Sha256IdSchema,
});
export type ArtifactManifest = z.infer<typeof ArtifactManifestSchema>;

export const ProviderProvenanceEntrySchema = z.strictObject({
  purpose: z.enum(['producer', 'evaluator']),
  providerInvocationId: WorkflowReferenceSchema,
  invocationSnapshotHash: Sha256IdSchema,
  routeSnapshotHash: Sha256IdSchema,
  promptSnapshotHash: Sha256IdSchema,
  contextSnapshotHash: Sha256IdSchema,
  harnessSnapshotHash: Sha256IdSchema,
  policySnapshotHash: Sha256IdSchema,
  requestedProvider: WorkflowReferenceSchema,
  requestedModel: WorkflowReferenceSchema,
  observedProvider: WorkflowReferenceSchema.nullable(),
  observedModel: WorkflowReferenceSchema.nullable(),
  transcriptArtifactId: WorkflowReferenceSchema,
  transcriptHash: Sha256IdSchema,
});
export type ProviderProvenanceEntry = z.infer<typeof ProviderProvenanceEntrySchema>;

export const ProviderProvenanceManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(PROVIDER_PROVENANCE_SCHEMA_VERSION),
    entries: z.array(ProviderProvenanceEntrySchema).max(10_000),
  })
  .superRefine((value, context) => {
    addDuplicateIssues(
      value.entries.map((entry) => entry.providerInvocationId),
      context,
      ['entries'],
      'provider invocation id',
    );
  });
export type ProviderProvenanceManifest = z.infer<typeof ProviderProvenanceManifestSchema>;

export const ProviderProvenanceSchema = ProviderProvenanceManifestSchema.extend({
  manifestHash: Sha256IdSchema,
});
export type ProviderProvenance = z.infer<typeof ProviderProvenanceSchema>;

const CapturedStreamSchema = z.strictObject({
  artifactId: WorkflowReferenceSchema,
  digest: Sha256IdSchema,
  byteLength: SafeIntegerSchema,
  truncated: z.boolean(),
});

const CommandOutputSchema = z.strictObject({
  stdout: CapturedStreamSchema,
  stderr: CapturedStreamSchema,
  fullOutputArtifactId: WorkflowReferenceSchema,
  fullOutputDigest: Sha256IdSchema,
  fullOutputByteLength: SafeIntegerSchema,
});

export const CommandEvidenceSchema = z.strictObject({
  kind: z.literal('command'),
  obligationId: WorkflowReferenceSchema,
  commandPolicyId: WorkflowReferenceSchema,
  resolvedSpecHash: Sha256IdSchema,
  argv: z.array(z.string().min(1).max(32_768)).min(1).max(1_024),
  cwd: ExportRelativePathSchema,
  timeoutMs: PositiveIntegerSchema,
  outputCapBytes: PositiveIntegerSchema,
  result: z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('completed'),
      exitCode: z.number().int().min(-2_147_483_648).max(2_147_483_647),
      output: CommandOutputSchema,
    }),
    z.strictObject({
      status: z.literal('timed-out'),
      elapsedMs: SafeIntegerSchema,
      output: CommandOutputSchema,
    }),
    z.strictObject({
      status: z.literal('runner-error'),
      errorCode: WorkflowReferenceSchema,
      errorArtifactId: WorkflowReferenceSchema,
      errorDigest: Sha256IdSchema,
      output: CommandOutputSchema,
    }),
    z.strictObject({
      status: z.literal('skipped'),
      reasonCode: z.enum(['policy-unavailable', 'platform-unsupported', 'dependency-missing']),
      detailDigest: Sha256IdSchema,
    }),
    z.strictObject({
      status: z.literal('cancelled'),
      reasonCode: WorkflowReferenceSchema,
      detailDigest: Sha256IdSchema,
      output: CommandOutputSchema,
    }),
  ]),
});
export type CommandEvidence = z.infer<typeof CommandEvidenceSchema>;

export const ArtifactEvidenceSchema = z.strictObject({
  kind: z.literal('artifact'),
  obligationId: WorkflowReferenceSchema,
  artifactId: WorkflowReferenceSchema,
  artifactKind: WorkflowReferenceSchema,
  pathPolicyId: WorkflowReferenceSchema,
  resolvedSpecHash: Sha256IdSchema,
  relativePath: ArtifactRelativePathSchema,
  declaredDigest: Sha256IdSchema,
  observedDigest: Sha256IdSchema,
  declaredByteLength: SafeIntegerSchema,
  observedByteLength: SafeIntegerSchema,
  collectorAttestationHash: Sha256IdSchema,
});
export type ArtifactEvidence = z.infer<typeof ArtifactEvidenceSchema>;

export const EvaluatorSnapshotManifestSchema = z.strictObject({
  schemaVersion: z.literal(EVALUATOR_SNAPSHOT_SCHEMA_VERSION),
  evaluatorId: WorkflowReferenceSchema,
  evaluatorVersion: WorkflowReferenceSchema,
  evaluationId: WorkflowReferenceSchema,
  providerInvocationId: WorkflowReferenceSchema,
  invocationSnapshotHash: Sha256IdSchema,
  requestedProvider: WorkflowReferenceSchema,
  observedProvider: WorkflowReferenceSchema.nullable(),
  requestedModel: WorkflowReferenceSchema,
  observedModel: WorkflowReferenceSchema.nullable(),
  routeSnapshotHash: Sha256IdSchema,
  promptSnapshotHash: Sha256IdSchema,
  contextSnapshotHash: Sha256IdSchema,
  harnessSnapshotHash: Sha256IdSchema,
  policySnapshotHash: Sha256IdSchema,
  targetObligationHash: Sha256IdSchema,
  evidenceSubjectHash: Sha256IdSchema,
});
export type EvaluatorSnapshotManifest = z.infer<typeof EvaluatorSnapshotManifestSchema>;

export const EvaluatorSnapshotSchema = z.strictObject({
  manifest: EvaluatorSnapshotManifestSchema,
  snapshotHash: Sha256IdSchema,
});
export type EvaluatorSnapshot = z.infer<typeof EvaluatorSnapshotSchema>;

export const EvaluatorEvidenceSchema = z.strictObject({
  kind: z.literal('evaluator'),
  obligationId: WorkflowReferenceSchema,
  evaluationId: WorkflowReferenceSchema,
  providerInvocationId: WorkflowReferenceSchema,
  invocationSnapshotHash: Sha256IdSchema,
  evidenceSubjectHash: Sha256IdSchema,
  obligationSubjectHash: Sha256IdSchema,
  snapshot: EvaluatorSnapshotSchema,
  result: z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('completed'),
      verdict: z.enum(['pass', 'fail', 'inconclusive']),
      rationaleArtifactId: WorkflowReferenceSchema,
      rationaleDigest: Sha256IdSchema,
    }),
    z.strictObject({
      status: z.literal('malformed'),
      reasonCode: WorkflowReferenceSchema,
      rawOutputArtifactId: WorkflowReferenceSchema,
      rawOutputDigest: Sha256IdSchema,
    }),
    z.strictObject({
      status: z.literal('transport-error'),
      errorCode: WorkflowReferenceSchema,
      errorArtifactId: WorkflowReferenceSchema,
      errorDigest: Sha256IdSchema,
      retryable: z.boolean(),
    }),
  ]),
});
export type EvaluatorEvidence = z.infer<typeof EvaluatorEvidenceSchema>;

export const DeterministicEvidenceSchema = z.discriminatedUnion('kind', [
  CommandEvidenceSchema,
  ArtifactEvidenceSchema,
]);
export type DeterministicEvidence = z.infer<typeof DeterministicEvidenceSchema>;

export const VerificationEvidenceSchema = z.discriminatedUnion('kind', [
  CommandEvidenceSchema,
  ArtifactEvidenceSchema,
  EvaluatorEvidenceSchema,
]);
export type VerificationEvidence = z.infer<typeof VerificationEvidenceSchema>;

export const NotApplicableDispositionSchema = z.strictObject({
  schemaVersion: z.literal(NOT_APPLICABLE_SCHEMA_VERSION),
  kind: z.literal('compiled-not-applicable'),
  reasonCode: z.enum(['control-node', 'approval-node', 'metadata-only', 'no-acceptance']),
  nodeSpecHash: Sha256IdSchema,
  obligationsHash: Sha256IdSchema,
});
export type NotApplicableDisposition = z.infer<typeof NotApplicableDispositionSchema>;

export const IntegrationEffectReceiptSchema = z.strictObject({
  effectReceiptId: WorkflowReferenceSchema,
  effectKey: WorkflowReferenceSchema,
  effectType: z.literal('git-integrate'),
  payloadHash: Sha256IdSchema,
  status: z.literal('COMMITTED'),
  externalId: WorkflowReferenceSchema.nullable(),
});

export const IntegrationSnapshotManifestSchema = z.strictObject({
  schemaVersion: z.literal(INTEGRATION_SNAPSHOT_SCHEMA_VERSION),
  before: GitObjectSnapshotSchema,
  after: GitObjectSnapshotSchema,
  effectReceipt: IntegrationEffectReceiptSchema,
});
export type IntegrationSnapshotManifest = z.infer<typeof IntegrationSnapshotManifestSchema>;

export const IntegrationSnapshotSchema = z.strictObject({
  manifest: IntegrationSnapshotManifestSchema,
  snapshotHash: Sha256IdSchema,
});
export type IntegrationSnapshot = z.infer<typeof IntegrationSnapshotSchema>;

export const EVIDENCE_ISSUE_CODES = [
  'WORKSPACE_IDENTITY_HASH_MISMATCH',
  'GIT_SNAPSHOT_HASH_MISMATCH',
  'OBLIGATIONS_HASH_MISMATCH',
  'POLICY_SNAPSHOT_HASH_MISMATCH',
  'COMMAND_SPEC_HASH_MISMATCH',
  'PATH_POLICY_SPEC_HASH_MISMATCH',
  'CHANGE_MANIFEST_HASH_MISMATCH',
  'CHANGE_MANIFEST_INCONSISTENT',
  'OUT_OF_POLICY_CHANGE',
  'ARTIFACT_MANIFEST_HASH_MISMATCH',
  'COLLECTOR_ATTESTATION_MISMATCH',
  'PROVIDER_PROVENANCE_HASH_MISMATCH',
  'PROVIDER_PROVENANCE_MISMATCH',
  'INTEGRATION_SNAPSHOT_HASH_MISMATCH',
  'NOT_APPLICABLE_DISPOSITION_REQUIRED',
  'NOT_APPLICABLE_DISPOSITION_FORBIDDEN',
  'NOT_APPLICABLE_DISPOSITION_MISMATCH',
  'DUPLICATE_OBLIGATION',
  'MISSING_EVIDENCE',
  'DUPLICATE_EVIDENCE',
  'EXTRA_EVIDENCE',
  'EVIDENCE_KIND_MISMATCH',
  'COMMAND_POLICY_NOT_FOUND',
  'COMMAND_POLICY_MISMATCH',
  'COMMAND_OUTPUT_CAP_EXCEEDED',
  'COMMAND_EXIT_MISMATCH',
  'COMMAND_TIMEOUT',
  'COMMAND_RUNNER_ERROR',
  'COMMAND_SKIPPED',
  'COMMAND_CANCELLED',
  'ARTIFACT_KIND_MISMATCH',
  'ARTIFACT_PATH_POLICY_NOT_FOUND',
  'ARTIFACT_PATH_POLICY_MISMATCH',
  'ARTIFACT_PATH_OUTSIDE_POLICY',
  'ARTIFACT_CARDINALITY_MISMATCH',
  'ARTIFACT_DIGEST_MISMATCH',
  'ARTIFACT_LENGTH_MISMATCH',
  'ARTIFACT_REFERENCE_MISSING',
  'ARTIFACT_REFERENCE_MISMATCH',
  'DUPLICATE_EVALUATION_ID',
  'DUPLICATE_EVALUATOR_INVOCATION',
  'DUPLICATE_EVALUATOR_INVOCATION_SNAPSHOT',
  'EVALUATOR_SUBJECT_MISMATCH',
  'EVALUATOR_OBLIGATION_MISMATCH',
  'EVALUATOR_SNAPSHOT_MISMATCH',
  'EVALUATOR_PROVENANCE_MISMATCH',
  'EVALUATOR_OBSERVED_MODEL_MISSING',
  'EVALUATOR_REJECTED',
  'EVALUATOR_INCONCLUSIVE',
  'EVALUATOR_MALFORMED',
  'EVALUATOR_TRANSPORT_ERROR',
] as const;
export const EvidenceIssueCodeSchema = z.enum(EVIDENCE_ISSUE_CODES);
export type EvidenceIssueCode = z.infer<typeof EvidenceIssueCodeSchema>;

export const EvidenceIssueSchema = z.strictObject({
  code: EvidenceIssueCodeSchema,
  source: z.enum(['contract', 'deterministic', 'evaluator']),
  disposition: z.enum(['fail', 'inconclusive']),
  obligationId: WorkflowReferenceSchema.nullable(),
  detail: z.string().min(1).max(2_048),
});
export type EvidenceIssue = z.infer<typeof EvidenceIssueSchema>;

const CreateEvidenceBundleInputSchema = z.strictObject({
  identity: AttemptWorkspaceIdentitySchema,
  obligations: z.array(WorkflowProofObligationSchema).max(10_000),
  verificationPolicy: VerificationPolicySnapshotSchema,
  changeManifest: ChangeManifestSchema,
  providerProvenance: ProviderProvenanceSchema,
  artifactManifest: ArtifactManifestSchema,
  integration: IntegrationSnapshotSchema.nullable().optional(),
  evidence: z.array(VerificationEvidenceSchema).max(100_000),
  notApplicableDisposition: NotApplicableDispositionSchema.nullable().optional(),
});

const EvidenceSubjectInputSchema = z.strictObject({
  identity: AttemptWorkspaceIdentitySchema,
  obligations: z.array(WorkflowProofObligationSchema).max(10_000),
  verificationPolicy: VerificationPolicySnapshotSchema,
  changeManifest: ChangeManifestSchema,
  providerProvenance: ProviderProvenanceSchema,
  artifactManifest: ArtifactManifestSchema,
  deterministicEvidence: z.array(DeterministicEvidenceSchema).max(100_000),
  notApplicableDisposition: NotApplicableDispositionSchema.nullable().optional(),
});

const EvaluatorObligationSubjectInputSchema = z.strictObject({
  evidenceSubjectHash: Sha256IdSchema,
  obligation: WorkflowProofObligationSchema,
});

const EvidenceBundleContentSchema = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_BUNDLE_SCHEMA_VERSION),
  analyzerVersion: z.literal(EVIDENCE_ANALYZER_VERSION),
  identity: AttemptWorkspaceIdentitySchema,
  obligations: z.array(WorkflowProofObligationSchema),
  verificationPolicy: VerificationPolicySnapshotSchema,
  changeManifest: ChangeManifestSchema,
  providerProvenance: ProviderProvenanceSchema,
  artifactManifest: ArtifactManifestSchema,
  integration: IntegrationSnapshotSchema.nullable(),
  evidence: z.array(VerificationEvidenceSchema),
  notApplicableDisposition: NotApplicableDispositionSchema.nullable(),
  evidenceSubjectHash: Sha256IdSchema,
  verdict: z.enum(['pass', 'fail', 'inconclusive']),
  issues: z.array(EvidenceIssueSchema),
});

export const EvidenceBundleSchema = EvidenceBundleContentSchema.extend({
  bundleHash: Sha256IdSchema,
});
export type EvidenceBundle = z.infer<typeof EvidenceBundleSchema>;
export type EvidenceVerdict = EvidenceBundle['verdict'];

export interface CreateEvidenceBundleInput {
  readonly identity: unknown;
  readonly obligations: readonly WorkflowProofObligation[];
  readonly verificationPolicy: unknown;
  readonly changeManifest: unknown;
  readonly providerProvenance: unknown;
  readonly artifactManifest: unknown;
  readonly integration?: unknown;
  readonly evidence: readonly VerificationEvidence[];
  readonly notApplicableDisposition?: unknown;
}

export interface DeriveEvidenceSubjectHashInput {
  readonly identity: unknown;
  readonly obligations: readonly WorkflowProofObligation[];
  readonly verificationPolicy: unknown;
  readonly changeManifest: unknown;
  readonly providerProvenance: unknown;
  readonly artifactManifest: unknown;
  readonly deterministicEvidence: readonly DeterministicEvidence[];
  readonly notApplicableDisposition?: unknown;
}

export const EVIDENCE_BUNDLE_ERROR_CODES = [
  'EVIDENCE_INPUT_INVALID',
  'EVIDENCE_BUNDLE_INVALID',
  'EVIDENCE_BUNDLE_TAMPERED',
  'EVIDENCE_BUNDLE_NOT_PASSING',
] as const;
export type EvidenceBundleErrorCode = (typeof EVIDENCE_BUNDLE_ERROR_CODES)[number];

export class EvidenceBundleContractError extends Error {
  override readonly name = 'EvidenceBundleContractError';

  constructor(
    readonly code: EvidenceBundleErrorCode,
    readonly details: readonly string[],
  ) {
    super(`evidence bundle contract rejected: ${code}`);
  }
}

export function deriveWorkspaceRecordHash(input: unknown): `sha256:${string}` {
  const manifest = parseOrThrow(WorkspaceIdentityManifestSchema, input, 'EVIDENCE_INPUT_INVALID');
  return versionedHash(WORKSPACE_IDENTITY_SCHEMA_VERSION, manifest);
}

export function deriveGitSnapshotHash(input: unknown): `sha256:${string}` {
  const manifest = parseOrThrow(GitSnapshotManifestSchema, input, 'EVIDENCE_INPUT_INVALID');
  return versionedHash(GIT_SNAPSHOT_SCHEMA_VERSION, manifest);
}

export function deriveObligationsHash(
  obligationsInput: readonly WorkflowProofObligation[],
): `sha256:${string}` {
  const obligations = parseOrThrow(
    z.array(WorkflowProofObligationSchema).max(10_000),
    obligationsInput,
    'EVIDENCE_INPUT_INVALID',
  );
  return versionedHash(OBLIGATIONS_SCHEMA_VERSION, sortObligations(obligations));
}

export function deriveObligationHash(input: unknown): `sha256:${string}` {
  const obligation = parseOrThrow(WorkflowProofObligationSchema, input, 'EVIDENCE_INPUT_INVALID');
  return versionedHash(OBLIGATIONS_SCHEMA_VERSION, obligation);
}

export function deriveCommandSpecHash(input: unknown): `sha256:${string}` {
  const manifest = parseOrThrow(CommandPolicySpecManifestSchema, input, 'EVIDENCE_INPUT_INVALID');
  return versionedHash(COMMAND_SPEC_SCHEMA_VERSION, manifest);
}

export function derivePathPolicySpecHash(input: unknown): `sha256:${string}` {
  const manifest = parseOrThrow(PathPolicySpecManifestSchema, input, 'EVIDENCE_INPUT_INVALID');
  return versionedHash(PATH_POLICY_SCHEMA_VERSION, normalizePathPolicyManifest(manifest));
}

export function deriveVerificationPolicySnapshotHash(input: unknown): `sha256:${string}` {
  const manifest = parseOrThrow(VerificationPolicyManifestSchema, input, 'EVIDENCE_INPUT_INVALID');
  return versionedHash(VERIFICATION_POLICY_SCHEMA_VERSION, normalizePolicyManifest(manifest));
}

export function deriveChangeManifestHash(input: unknown): `sha256:${string}` {
  const content = parseOrThrow(ChangeManifestContentSchema, input, 'EVIDENCE_INPUT_INVALID');
  return versionedHash(CHANGE_MANIFEST_SCHEMA_VERSION, normalizeChangeContent(content));
}

export function deriveCollectorAttestationHash(input: unknown): `sha256:${string}` {
  const manifest = parseOrThrow(
    CollectorAttestationManifestSchema,
    input,
    'EVIDENCE_INPUT_INVALID',
  );
  return versionedHash(COLLECTOR_ATTESTATION_SCHEMA_VERSION, manifest);
}

export function deriveArtifactManifestHash(input: unknown): `sha256:${string}` {
  const content = parseOrThrow(ArtifactManifestContentSchema, input, 'EVIDENCE_INPUT_INVALID');
  return versionedHash(ARTIFACT_MANIFEST_SCHEMA_VERSION, normalizeArtifactContent(content));
}

export function deriveProviderProvenanceHash(input: unknown): `sha256:${string}` {
  const manifest = parseOrThrow(ProviderProvenanceManifestSchema, input, 'EVIDENCE_INPUT_INVALID');
  return versionedHash(PROVIDER_PROVENANCE_SCHEMA_VERSION, normalizeProviderManifest(manifest));
}

export function deriveIntegrationSnapshotHash(input: unknown): `sha256:${string}` {
  const manifest = parseOrThrow(IntegrationSnapshotManifestSchema, input, 'EVIDENCE_INPUT_INVALID');
  return versionedHash(INTEGRATION_SNAPSHOT_SCHEMA_VERSION, manifest);
}

export function deriveEvaluatorSnapshotHash(input: unknown): `sha256:${string}` {
  const manifest = parseOrThrow(EvaluatorSnapshotManifestSchema, input, 'EVIDENCE_INPUT_INVALID');
  return versionedHash(EVALUATOR_SNAPSHOT_SCHEMA_VERSION, manifest);
}

export function deriveEvaluatorObligationSubjectHash(input: {
  readonly evidenceSubjectHash: string;
  readonly obligation: WorkflowProofObligation;
}): `sha256:${string}` {
  const parsed = parseOrThrow(
    EvaluatorObligationSubjectInputSchema,
    input,
    'EVIDENCE_INPUT_INVALID',
  );
  return versionedHash(EVALUATOR_SUBJECT_SCHEMA_VERSION, {
    evidenceSubjectHash: parsed.evidenceSubjectHash,
    targetObligationHash: deriveObligationHash(parsed.obligation),
  });
}

export function deriveEvidenceSubjectHash(
  input: DeriveEvidenceSubjectHashInput,
): `sha256:${string}` {
  const parsed = parseOrThrow(EvidenceSubjectInputSchema, input, 'EVIDENCE_INPUT_INVALID');
  return evidenceSubjectHash(
    parsed.identity,
    sortObligations(parsed.obligations),
    normalizeVerificationPolicy(parsed.verificationPolicy),
    normalizeChangeManifest(parsed.changeManifest),
    normalizeProviderProvenance(parsed.providerProvenance),
    normalizeArtifactManifest(parsed.artifactManifest),
    sortEvidence(parsed.deterministicEvidence),
    parsed.notApplicableDisposition ?? null,
  );
}

export function createEvidenceBundle(input: CreateEvidenceBundleInput): EvidenceBundle {
  const parsed = parseOrThrow(CreateEvidenceBundleInputSchema, input, 'EVIDENCE_INPUT_INVALID');
  const identity = parsed.identity;
  const obligations = sortObligations(parsed.obligations);
  const verificationPolicy = normalizeVerificationPolicy(parsed.verificationPolicy);
  const changeManifest = normalizeChangeManifest(parsed.changeManifest);
  const providerProvenance = normalizeProviderProvenance(parsed.providerProvenance);
  const artifactManifest = normalizeArtifactManifest(parsed.artifactManifest);
  const integration = parsed.integration ? normalizeIntegrationSnapshot(parsed.integration) : null;
  const evidence = sortEvidence(parsed.evidence);
  const notApplicableDisposition = parsed.notApplicableDisposition ?? null;
  const analysis = analyzeEvidence({
    identity,
    obligations,
    verificationPolicy,
    changeManifest,
    providerProvenance,
    artifactManifest,
    integration,
    evidence,
    notApplicableDisposition,
  });
  const content = EvidenceBundleContentSchema.parse({
    schemaVersion: EVIDENCE_BUNDLE_SCHEMA_VERSION,
    analyzerVersion: EVIDENCE_ANALYZER_VERSION,
    identity,
    obligations,
    verificationPolicy,
    changeManifest,
    providerProvenance,
    artifactManifest,
    integration,
    evidence,
    notApplicableDisposition,
    evidenceSubjectHash: analysis.evidenceSubjectHash,
    verdict: analysis.verdict,
    issues: analysis.issues,
  });
  const bundle = EvidenceBundleSchema.parse({
    ...content,
    bundleHash: versionedHash(EVIDENCE_BUNDLE_SCHEMA_VERSION, content),
  });
  return deepFreeze(bundle);
}

/**
 * Rebuilds all derived fields and verifies canonical internal integrity.
 * Adversarial export authenticity additionally requires the immutable ledger
 * and the later signature boundary.
 */
export function verifyEvidenceBundle(input: unknown): EvidenceBundle {
  const parsed = parseOrThrow(EvidenceBundleSchema, input, 'EVIDENCE_BUNDLE_INVALID');
  const rebuilt = createEvidenceBundle({
    identity: parsed.identity,
    obligations: parsed.obligations,
    verificationPolicy: parsed.verificationPolicy,
    changeManifest: parsed.changeManifest,
    providerProvenance: parsed.providerProvenance,
    artifactManifest: parsed.artifactManifest,
    integration: parsed.integration,
    evidence: parsed.evidence,
    notApplicableDisposition: parsed.notApplicableDisposition,
  });
  if (canonicalJson(parsed) !== canonicalJson(rebuilt)) {
    throw new EvidenceBundleContractError('EVIDENCE_BUNDLE_TAMPERED', [
      'canonical content, derived verdict, issue set, ordering, or bundle hash does not match',
    ]);
  }
  return rebuilt;
}

export function assertEvidenceBundlePass(input: unknown): EvidenceBundle {
  const bundle = verifyEvidenceBundle(input);
  if (bundle.verdict !== 'pass') {
    throw new EvidenceBundleContractError(
      'EVIDENCE_BUNDLE_NOT_PASSING',
      bundle.issues.map((entry) => `${entry.code}:${entry.obligationId ?? '-'}`),
    );
  }
  return bundle;
}

interface AnalyzeEvidenceInput {
  identity: AttemptWorkspaceIdentity;
  obligations: readonly WorkflowProofObligation[];
  verificationPolicy: VerificationPolicySnapshot;
  changeManifest: ChangeManifest;
  providerProvenance: ProviderProvenance;
  artifactManifest: ArtifactManifest;
  integration: IntegrationSnapshot | null;
  evidence: readonly VerificationEvidence[];
  notApplicableDisposition: NotApplicableDisposition | null;
}

interface EvidenceAnalysis {
  readonly evidenceSubjectHash: `sha256:${string}`;
  readonly verdict: EvidenceVerdict;
  readonly issues: readonly EvidenceIssue[];
}

function analyzeEvidence(input: AnalyzeEvidenceInput): EvidenceAnalysis {
  const issues: EvidenceIssue[] = [];
  const artifactsById = new Map(
    input.artifactManifest.entries.map((entry) => [entry.artifactId, entry] as const),
  );
  const providerById = new Map(
    input.providerProvenance.entries.map((entry) => [entry.providerInvocationId, entry] as const),
  );
  const deterministicEvidence = input.evidence.filter(
    (entry): entry is DeterministicEvidence => entry.kind !== 'evaluator',
  );
  const subjectHash = evidenceSubjectHash(
    input.identity,
    input.obligations,
    input.verificationPolicy,
    input.changeManifest,
    input.providerProvenance,
    input.artifactManifest,
    deterministicEvidence,
    input.notApplicableDisposition,
  );

  analyzeCoreIntegrity(input, artifactsById, issues);
  analyzeNotApplicable(input, issues);
  analyzeEvidenceMultiplicity(input.evidence, issues);

  const obligationsById = groupByObligationId(input.obligations);
  const evidenceById = groupByObligationId(input.evidence);

  for (const [obligationId, entries] of obligationsById) {
    if (entries.length > 1) {
      issues.push(
        issue(
          'DUPLICATE_OBLIGATION',
          'contract',
          'fail',
          obligationId,
          `obligation id occurs ${entries.length} times`,
        ),
      );
    }
  }

  for (const [obligationId] of evidenceById) {
    if (!obligationsById.has(obligationId)) {
      issues.push(
        issue(
          'EXTRA_EVIDENCE',
          'contract',
          'fail',
          obligationId,
          'evidence does not correspond to a compiled proof obligation',
        ),
      );
    }
  }

  for (const [obligationId, obligationEntries] of obligationsById) {
    if (obligationEntries.length !== 1) continue;
    const obligation = obligationEntries[0];
    if (obligation === undefined) continue;
    const entries = evidenceById.get(obligationId) ?? [];

    if (entries.length === 0) {
      issues.push(
        issue(
          'MISSING_EVIDENCE',
          obligation.kind === 'evaluator' ? 'evaluator' : 'deterministic',
          obligation.kind === 'evaluator' ? 'inconclusive' : 'fail',
          obligationId,
          `${obligation.kind} proof obligation has no evidence`,
        ),
      );
      continue;
    }

    if (obligation.kind === 'artifact') {
      const artifacts = entries.filter(
        (entry): entry is ArtifactEvidence => entry.kind === 'artifact',
      );
      if (artifacts.length !== entries.length) {
        issues.push(
          issue(
            'EVIDENCE_KIND_MISMATCH',
            'deterministic',
            'fail',
            obligationId,
            'artifact obligation received non-artifact evidence',
          ),
        );
      }
      analyzeArtifactCardinality(obligation, artifacts, input.verificationPolicy, issues);
      for (const entry of artifacts) {
        analyzeArtifact(
          input.identity,
          obligation,
          entry,
          input.verificationPolicy,
          artifactsById,
          issues,
        );
      }
      continue;
    }

    if (entries.length !== 1) {
      issues.push(
        issue(
          'DUPLICATE_EVIDENCE',
          'contract',
          'fail',
          obligationId,
          `${obligation.kind} obligation requires exactly one evidence result`,
        ),
      );
      continue;
    }

    const entry = entries[0];
    if (entry === undefined || entry.kind !== obligation.kind) {
      issues.push(
        issue(
          'EVIDENCE_KIND_MISMATCH',
          'contract',
          'fail',
          obligationId,
          `expected ${obligation.kind} evidence`,
        ),
      );
      continue;
    }

    if (obligation.kind === 'command' && entry.kind === 'command') {
      analyzeCommand(obligation, entry, input.verificationPolicy, artifactsById, issues);
    } else if (obligation.kind === 'evaluator' && entry.kind === 'evaluator') {
      analyzeEvaluator(
        input.identity,
        obligation,
        entry,
        subjectHash,
        providerById,
        artifactsById,
        issues,
      );
    }
  }

  const sortedIssues = sortIssues(issues);
  const verdict: EvidenceVerdict = sortedIssues.some((entry) => entry.disposition === 'fail')
    ? 'fail'
    : sortedIssues.some((entry) => entry.disposition === 'inconclusive')
      ? 'inconclusive'
      : 'pass';
  return { evidenceSubjectHash: subjectHash, verdict, issues: sortedIssues };
}

function analyzeCoreIntegrity(
  input: AnalyzeEvidenceInput,
  artifactsById: ReadonlyMap<string, ArtifactManifestEntry>,
  issues: EvidenceIssue[],
): void {
  if (
    input.identity.workspace.recordHash !==
    deriveWorkspaceRecordHash(input.identity.workspace.manifest)
  ) {
    issues.push(
      issue(
        'WORKSPACE_IDENTITY_HASH_MISMATCH',
        'contract',
        'fail',
        null,
        'workspace record hash does not match the persisted realpath identity manifest',
      ),
    );
  }
  if (
    input.identity.gitSnapshot.snapshotHash !==
    deriveGitSnapshotHash(input.identity.gitSnapshot.manifest)
  ) {
    issues.push(
      issue(
        'GIT_SNAPSHOT_HASH_MISMATCH',
        'contract',
        'fail',
        null,
        'base/head commit and tree snapshot hash does not match',
      ),
    );
  }
  if (input.identity.obligationsHash !== deriveObligationsHash(input.obligations)) {
    issues.push(
      issue(
        'OBLIGATIONS_HASH_MISMATCH',
        'contract',
        'fail',
        null,
        'compiled obligations hash does not match the supplied obligation set',
      ),
    );
  }
  if (
    input.verificationPolicy.snapshotHash !==
      deriveVerificationPolicySnapshotHash(input.verificationPolicy.manifest) ||
    input.identity.policySnapshotHash !== input.verificationPolicy.snapshotHash
  ) {
    issues.push(
      issue(
        'POLICY_SNAPSHOT_HASH_MISMATCH',
        'contract',
        'fail',
        null,
        'verification policy snapshot is not bound to the attempt identity',
      ),
    );
  }
  for (const command of input.verificationPolicy.manifest.commands) {
    if (command.resolvedSpecHash !== deriveCommandSpecHash(command.manifest)) {
      issues.push(
        issue(
          'COMMAND_SPEC_HASH_MISMATCH',
          'contract',
          'fail',
          null,
          `command policy ${command.manifest.commandPolicyId} has an invalid resolved spec hash`,
        ),
      );
    }
  }
  for (const pathPolicy of input.verificationPolicy.manifest.paths) {
    if (pathPolicy.resolvedSpecHash !== derivePathPolicySpecHash(pathPolicy.manifest)) {
      issues.push(
        issue(
          'PATH_POLICY_SPEC_HASH_MISMATCH',
          'contract',
          'fail',
          null,
          `path policy ${pathPolicy.manifest.pathPolicyId} has an invalid resolved spec hash`,
        ),
      );
    }
  }
  analyzeChangeManifest(input, artifactsById, issues);
  analyzeArtifactManifest(input.identity, input.artifactManifest, issues);
  analyzeProviderProvenance(input.identity, input.providerProvenance, artifactsById, issues);
  if (
    input.integration !== null &&
    input.integration.snapshotHash !== deriveIntegrationSnapshotHash(input.integration.manifest)
  ) {
    issues.push(
      issue(
        'INTEGRATION_SNAPSHOT_HASH_MISMATCH',
        'contract',
        'fail',
        null,
        'integration before/after snapshot or effect receipt hash does not match',
      ),
    );
  }
}

function analyzeNotApplicable(input: AnalyzeEvidenceInput, issues: EvidenceIssue[]): void {
  if (input.obligations.length === 0) {
    const disposition = input.notApplicableDisposition;
    if (disposition === null) {
      issues.push(
        issue(
          'NOT_APPLICABLE_DISPOSITION_REQUIRED',
          'contract',
          'fail',
          null,
          'zero obligations require a compiled typed not-applicable disposition',
        ),
      );
      return;
    }
    if (
      disposition.nodeSpecHash !== input.identity.nodeSpecHash ||
      disposition.obligationsHash !== input.identity.obligationsHash ||
      disposition.obligationsHash !== deriveObligationsHash(input.obligations)
    ) {
      issues.push(
        issue(
          'NOT_APPLICABLE_DISPOSITION_MISMATCH',
          'contract',
          'fail',
          null,
          'not-applicable disposition is not bound to the compiled node and empty obligation set',
        ),
      );
    }
  } else if (input.notApplicableDisposition !== null) {
    issues.push(
      issue(
        'NOT_APPLICABLE_DISPOSITION_FORBIDDEN',
        'contract',
        'fail',
        null,
        'not-applicable disposition is only valid for a compiled zero-obligation node',
      ),
    );
  }
}

function analyzeChangeManifest(
  input: AnalyzeEvidenceInput,
  artifactsById: ReadonlyMap<string, ArtifactManifestEntry>,
  issues: EvidenceIssue[],
): void {
  const manifest = input.changeManifest;
  if (manifest.manifestHash !== deriveChangeManifestHash(changeContent(manifest))) {
    issues.push(
      issue(
        'CHANGE_MANIFEST_HASH_MISMATCH',
        'contract',
        'fail',
        null,
        'change manifest hash does not match its canonical content',
      ),
    );
  }
  if (manifest.outOfPolicyPaths.length > 0) {
    issues.push(
      issue(
        'OUT_OF_POLICY_CHANGE',
        'deterministic',
        'fail',
        null,
        `${manifest.outOfPolicyPaths.length} changed path(s) are outside policy`,
      ),
    );
  }
  const treesEqual =
    input.identity.gitSnapshot.manifest.base.tree === input.identity.gitSnapshot.manifest.head.tree;
  const hasPaths = manifest.changedPaths.length > 0 || manifest.untrackedPaths.length > 0;
  if (manifest.change.kind === 'no-diff') {
    if (!treesEqual || hasPaths) {
      issues.push(
        issue(
          'CHANGE_MANIFEST_INCONSISTENT',
          'deterministic',
          'fail',
          null,
          'typed no-diff requires equal base/head trees and empty changed/untracked paths',
        ),
      );
    }
  } else {
    if (!hasPaths) {
      issues.push(
        issue(
          'CHANGE_MANIFEST_INCONSISTENT',
          'deterministic',
          'fail',
          null,
          'diff evidence requires at least one changed or untracked path',
        ),
      );
    }
    addArtifactReferenceIssues(
      artifactsById,
      {
        artifactId: manifest.change.diffArtifactId,
        contentHash: manifest.change.diffHash,
        byteLength: manifest.change.diffByteLength,
        producerKind: 'git-diff',
      },
      null,
      issues,
    );
  }
}

function analyzeArtifactManifest(
  identity: AttemptWorkspaceIdentity,
  artifactManifest: ArtifactManifest,
  issues: EvidenceIssue[],
): void {
  if (
    artifactManifest.manifestHash !== deriveArtifactManifestHash(artifactContent(artifactManifest))
  ) {
    issues.push(
      issue(
        'ARTIFACT_MANIFEST_HASH_MISMATCH',
        'contract',
        'fail',
        null,
        'artifact manifest hash does not match its canonical entries',
      ),
    );
  }
  for (const entry of artifactManifest.entries) {
    const attestation = entry.collector;
    const manifest = attestation.manifest;
    if (
      attestation.attestationHash !== deriveCollectorAttestationHash(manifest) ||
      manifest.workspaceId !== identity.workspace.manifest.workspaceId ||
      manifest.workspaceGeneration !== identity.workspace.manifest.generation ||
      manifest.workspaceRecordHash !== identity.workspace.recordHash ||
      manifest.artifactId !== entry.artifactId ||
      manifest.sourceKind !== entry.producerKind ||
      manifest.contentHash !== entry.contentHash ||
      manifest.byteLength !== entry.byteLength ||
      manifest.relativePath !== entry.relativePath
    ) {
      issues.push(
        issue(
          'COLLECTOR_ATTESTATION_MISMATCH',
          'contract',
          'fail',
          null,
          `collector attestation for artifact ${entry.artifactId} is not bound to its workspace manifest entry`,
        ),
      );
    }
  }
}

function analyzeProviderProvenance(
  identity: AttemptWorkspaceIdentity,
  provenance: ProviderProvenance,
  artifactsById: ReadonlyMap<string, ArtifactManifestEntry>,
  issues: EvidenceIssue[],
): void {
  if (provenance.manifestHash !== deriveProviderProvenanceHash(providerContent(provenance))) {
    issues.push(
      issue(
        'PROVIDER_PROVENANCE_HASH_MISMATCH',
        'contract',
        'fail',
        null,
        'provider provenance hash does not match its canonical entries',
      ),
    );
  }
  for (const entry of provenance.entries) {
    if (entry.policySnapshotHash !== identity.policySnapshotHash) {
      issues.push(
        issue(
          'PROVIDER_PROVENANCE_MISMATCH',
          'contract',
          'fail',
          null,
          `provider invocation ${entry.providerInvocationId} is bound to a different policy snapshot`,
        ),
      );
    }
    addArtifactReferenceIssues(
      artifactsById,
      {
        artifactId: entry.transcriptArtifactId,
        contentHash: entry.transcriptHash,
        producerKind: entry.purpose === 'evaluator' ? 'evaluator' : 'provider',
      },
      null,
      issues,
    );
  }
}

function analyzeEvidenceMultiplicity(
  evidence: readonly VerificationEvidence[],
  issues: EvidenceIssue[],
): void {
  const evaluatorEntries = evidence.filter(
    (entry): entry is EvaluatorEvidence => entry.kind === 'evaluator',
  );
  addRepeatedValueIssues(
    evaluatorEntries,
    (entry) => entry.evaluationId,
    'DUPLICATE_EVALUATION_ID',
    'evaluation id',
    issues,
  );
  addRepeatedValueIssues(
    evaluatorEntries,
    (entry) => entry.providerInvocationId,
    'DUPLICATE_EVALUATOR_INVOCATION',
    'evaluator provider invocation id',
    issues,
  );
  addRepeatedValueIssues(
    evaluatorEntries,
    (entry) => entry.invocationSnapshotHash,
    'DUPLICATE_EVALUATOR_INVOCATION_SNAPSHOT',
    'evaluator invocation snapshot hash',
    issues,
  );
}

function analyzeCommand(
  obligation: Extract<WorkflowProofObligation, { kind: 'command' }>,
  evidence: CommandEvidence,
  policy: VerificationPolicySnapshot,
  artifactsById: ReadonlyMap<string, ArtifactManifestEntry>,
  issues: EvidenceIssue[],
): void {
  const spec = policy.manifest.commands.find(
    (entry) => entry.manifest.commandPolicyId === obligation.commandPolicyId,
  );
  if (spec === undefined) {
    issues.push(
      issue(
        'COMMAND_POLICY_NOT_FOUND',
        'deterministic',
        'fail',
        obligation.obligationId,
        `compiled command policy ${obligation.commandPolicyId} is absent from the pinned snapshot`,
      ),
    );
  } else if (
    evidence.commandPolicyId !== obligation.commandPolicyId ||
    evidence.resolvedSpecHash !== spec.resolvedSpecHash ||
    canonicalJson(evidence.argv) !== canonicalJson(spec.manifest.argv) ||
    evidence.cwd !== spec.manifest.cwd ||
    evidence.timeoutMs !== spec.manifest.timeoutMs ||
    evidence.outputCapBytes !== spec.manifest.outputCapBytes
  ) {
    issues.push(
      issue(
        'COMMAND_POLICY_MISMATCH',
        'deterministic',
        'fail',
        obligation.obligationId,
        'executed argv, cwd, timeout, output cap, or resolved spec hash differs from policy',
      ),
    );
  }

  if (evidence.result.status === 'skipped') {
    issues.push(
      issue(
        'COMMAND_SKIPPED',
        'deterministic',
        'fail',
        obligation.obligationId,
        `required command was skipped (${evidence.result.reasonCode})`,
      ),
    );
    return;
  }

  addCommandOutputIssues(
    evidence.result.output,
    evidence.outputCapBytes,
    obligation.obligationId,
    artifactsById,
    issues,
  );
  if (evidence.result.status === 'completed') {
    if (evidence.result.exitCode !== obligation.expectedExitCode) {
      issues.push(
        issue(
          'COMMAND_EXIT_MISMATCH',
          'deterministic',
          'fail',
          obligation.obligationId,
          `expected exit ${obligation.expectedExitCode} but observed ${evidence.result.exitCode}`,
        ),
      );
    }
  } else if (evidence.result.status === 'timed-out') {
    issues.push(
      issue(
        'COMMAND_TIMEOUT',
        'deterministic',
        'fail',
        obligation.obligationId,
        'verification command timed out',
      ),
    );
  } else if (evidence.result.status === 'runner-error') {
    addArtifactReferenceIssues(
      artifactsById,
      {
        artifactId: evidence.result.errorArtifactId,
        contentHash: evidence.result.errorDigest,
        producerKind: 'command-runner',
      },
      obligation.obligationId,
      issues,
    );
    issues.push(
      issue(
        'COMMAND_RUNNER_ERROR',
        'deterministic',
        'fail',
        obligation.obligationId,
        `verification command runner failed (${evidence.result.errorCode})`,
      ),
    );
  } else {
    issues.push(
      issue(
        'COMMAND_CANCELLED',
        'deterministic',
        'fail',
        obligation.obligationId,
        `verification command was cancelled (${evidence.result.reasonCode})`,
      ),
    );
  }
}

function addCommandOutputIssues(
  output: z.infer<typeof CommandOutputSchema>,
  outputCapBytes: number,
  obligationId: string,
  artifactsById: ReadonlyMap<string, ArtifactManifestEntry>,
  issues: EvidenceIssue[],
): void {
  for (const stream of [output.stdout, output.stderr]) {
    if (stream.byteLength > outputCapBytes) {
      issues.push(
        issue(
          'COMMAND_OUTPUT_CAP_EXCEEDED',
          'deterministic',
          'fail',
          obligationId,
          `bounded command stream ${stream.artifactId} exceeds the pinned output cap`,
        ),
      );
    }
    addArtifactReferenceIssues(
      artifactsById,
      {
        artifactId: stream.artifactId,
        contentHash: stream.digest,
        byteLength: stream.byteLength,
        producerKind: 'command-runner',
      },
      obligationId,
      issues,
    );
  }
  addArtifactReferenceIssues(
    artifactsById,
    {
      artifactId: output.fullOutputArtifactId,
      contentHash: output.fullOutputDigest,
      byteLength: output.fullOutputByteLength,
      producerKind: 'command-runner',
    },
    obligationId,
    issues,
  );
}

function analyzeArtifactCardinality(
  obligation: Extract<WorkflowProofObligation, { kind: 'artifact' }>,
  evidence: readonly ArtifactEvidence[],
  policy: VerificationPolicySnapshot,
  issues: EvidenceIssue[],
): void {
  const spec = policy.manifest.paths.find(
    (entry) => entry.manifest.pathPolicyId === obligation.pathPolicyId,
  );
  if (spec === undefined) return;
  if (
    evidence.length < spec.manifest.minArtifacts ||
    evidence.length > spec.manifest.maxArtifacts
  ) {
    issues.push(
      issue(
        'ARTIFACT_CARDINALITY_MISMATCH',
        'deterministic',
        'fail',
        obligation.obligationId,
        `observed ${evidence.length} artifact(s), expected ${spec.manifest.minArtifacts}..${spec.manifest.maxArtifacts}`,
      ),
    );
  }
}

function analyzeArtifact(
  _identity: AttemptWorkspaceIdentity,
  obligation: Extract<WorkflowProofObligation, { kind: 'artifact' }>,
  evidence: ArtifactEvidence,
  policy: VerificationPolicySnapshot,
  artifactsById: ReadonlyMap<string, ArtifactManifestEntry>,
  issues: EvidenceIssue[],
): void {
  if (evidence.artifactKind !== obligation.artifactKind) {
    issues.push(
      issue(
        'ARTIFACT_KIND_MISMATCH',
        'deterministic',
        'fail',
        obligation.obligationId,
        'artifact kind does not match the compiled obligation',
      ),
    );
  }
  const spec = policy.manifest.paths.find(
    (entry) => entry.manifest.pathPolicyId === obligation.pathPolicyId,
  );
  if (spec === undefined) {
    issues.push(
      issue(
        'ARTIFACT_PATH_POLICY_NOT_FOUND',
        'deterministic',
        'fail',
        obligation.obligationId,
        `compiled path policy ${obligation.pathPolicyId} is absent from the pinned snapshot`,
      ),
    );
  } else {
    if (
      evidence.pathPolicyId !== obligation.pathPolicyId ||
      evidence.resolvedSpecHash !== spec.resolvedSpecHash
    ) {
      issues.push(
        issue(
          'ARTIFACT_PATH_POLICY_MISMATCH',
          'deterministic',
          'fail',
          obligation.obligationId,
          'artifact path policy id or resolved spec hash does not match',
        ),
      );
    }
    if (
      !spec.manifest.allowedGlobs.some((glob) => matchesExportGlob(glob, evidence.relativePath))
    ) {
      issues.push(
        issue(
          'ARTIFACT_PATH_OUTSIDE_POLICY',
          'deterministic',
          'fail',
          obligation.obligationId,
          `artifact path ${evidence.relativePath} is outside the pinned path policy`,
        ),
      );
    }
  }
  if (evidence.declaredDigest !== evidence.observedDigest) {
    issues.push(
      issue(
        'ARTIFACT_DIGEST_MISMATCH',
        'deterministic',
        'fail',
        obligation.obligationId,
        'declared artifact digest differs from the trusted collector observation',
      ),
    );
  }
  if (evidence.declaredByteLength !== evidence.observedByteLength) {
    issues.push(
      issue(
        'ARTIFACT_LENGTH_MISMATCH',
        'deterministic',
        'fail',
        obligation.obligationId,
        'declared artifact byte length differs from the trusted collector observation',
      ),
    );
  }
  const artifact = artifactsById.get(evidence.artifactId);
  addArtifactReferenceIssues(
    artifactsById,
    {
      artifactId: evidence.artifactId,
      artifactKind: evidence.artifactKind,
      contentHash: evidence.observedDigest,
      byteLength: evidence.observedByteLength,
      relativePath: evidence.relativePath,
      producerKind: 'workspace-collector',
      collectorAttestationHash: evidence.collectorAttestationHash,
    },
    obligation.obligationId,
    issues,
  );
  if (
    artifact !== undefined &&
    artifact.collector.attestationHash !== evidence.collectorAttestationHash
  ) {
    issues.push(
      issue(
        'COLLECTOR_ATTESTATION_MISMATCH',
        'deterministic',
        'fail',
        obligation.obligationId,
        'artifact evidence references a different collector attestation',
      ),
    );
  }
}

function analyzeEvaluator(
  identity: AttemptWorkspaceIdentity,
  obligation: Extract<WorkflowProofObligation, { kind: 'evaluator' }>,
  evidence: EvaluatorEvidence,
  subjectHash: `sha256:${string}`,
  providerById: ReadonlyMap<string, ProviderProvenanceEntry>,
  artifactsById: ReadonlyMap<string, ArtifactManifestEntry>,
  issues: EvidenceIssue[],
): void {
  const targetObligationHash = deriveObligationHash(obligation);
  const obligationSubjectHash = deriveEvaluatorObligationSubjectHash({
    evidenceSubjectHash: subjectHash,
    obligation,
  });
  const manifest = evidence.snapshot.manifest;
  if (evidence.evidenceSubjectHash !== subjectHash) {
    issues.push(
      issue(
        'EVALUATOR_SUBJECT_MISMATCH',
        'evaluator',
        'inconclusive',
        obligation.obligationId,
        'evaluator verdict is bound to a different deterministic evidence subject',
      ),
    );
  }
  if (
    evidence.obligationSubjectHash !== obligationSubjectHash ||
    manifest.targetObligationHash !== targetObligationHash ||
    manifest.evidenceSubjectHash !== subjectHash
  ) {
    issues.push(
      issue(
        'EVALUATOR_OBLIGATION_MISMATCH',
        'evaluator',
        'fail',
        obligation.obligationId,
        'evaluator verdict is not bound to this exact compiled obligation',
      ),
    );
  }
  if (evidence.snapshot.snapshotHash !== deriveEvaluatorSnapshotHash(manifest)) {
    issues.push(
      issue(
        'EVALUATOR_SNAPSHOT_MISMATCH',
        'evaluator',
        'inconclusive',
        obligation.obligationId,
        'evaluator snapshot hash does not match its canonical manifest',
      ),
    );
  }
  const provenance = providerById.get(evidence.providerInvocationId);
  if (
    provenance === undefined ||
    provenance.purpose !== 'evaluator' ||
    evidence.evaluationId !== manifest.evaluationId ||
    evidence.providerInvocationId !== manifest.providerInvocationId ||
    evidence.invocationSnapshotHash !== manifest.invocationSnapshotHash ||
    provenance.invocationSnapshotHash !== manifest.invocationSnapshotHash ||
    provenance.routeSnapshotHash !== manifest.routeSnapshotHash ||
    provenance.promptSnapshotHash !== manifest.promptSnapshotHash ||
    provenance.contextSnapshotHash !== manifest.contextSnapshotHash ||
    provenance.harnessSnapshotHash !== manifest.harnessSnapshotHash ||
    provenance.policySnapshotHash !== manifest.policySnapshotHash ||
    manifest.policySnapshotHash !== identity.policySnapshotHash ||
    provenance.requestedProvider !== manifest.requestedProvider ||
    provenance.observedProvider !== manifest.observedProvider ||
    provenance.requestedModel !== manifest.requestedModel ||
    provenance.observedModel !== manifest.observedModel
  ) {
    issues.push(
      issue(
        'EVALUATOR_PROVENANCE_MISMATCH',
        'evaluator',
        'inconclusive',
        obligation.obligationId,
        'evaluator result does not match the pinned provider invocation provenance',
      ),
    );
  }

  if (evidence.result.status === 'completed') {
    if (manifest.observedProvider === null || manifest.observedModel === null) {
      issues.push(
        issue(
          'EVALUATOR_OBSERVED_MODEL_MISSING',
          'evaluator',
          'inconclusive',
          obligation.obligationId,
          'completed evaluator result has no observed provider/model identity',
        ),
      );
    }
    addArtifactReferenceIssues(
      artifactsById,
      {
        artifactId: evidence.result.rationaleArtifactId,
        contentHash: evidence.result.rationaleDigest,
        producerKind: 'evaluator',
      },
      obligation.obligationId,
      issues,
    );
    if (evidence.result.verdict === 'fail') {
      issues.push(
        issue(
          'EVALUATOR_REJECTED',
          'evaluator',
          'fail',
          obligation.obligationId,
          'evaluator returned fail',
        ),
      );
    } else if (evidence.result.verdict === 'inconclusive') {
      issues.push(
        issue(
          'EVALUATOR_INCONCLUSIVE',
          'evaluator',
          'inconclusive',
          obligation.obligationId,
          'evaluator returned inconclusive',
        ),
      );
    }
  } else if (evidence.result.status === 'malformed') {
    addArtifactReferenceIssues(
      artifactsById,
      {
        artifactId: evidence.result.rawOutputArtifactId,
        contentHash: evidence.result.rawOutputDigest,
        producerKind: 'evaluator',
      },
      obligation.obligationId,
      issues,
    );
    issues.push(
      issue(
        'EVALUATOR_MALFORMED',
        'evaluator',
        'inconclusive',
        obligation.obligationId,
        `evaluator output was malformed (${evidence.result.reasonCode})`,
      ),
    );
  } else {
    addArtifactReferenceIssues(
      artifactsById,
      {
        artifactId: evidence.result.errorArtifactId,
        contentHash: evidence.result.errorDigest,
        producerKind: 'evaluator',
      },
      obligation.obligationId,
      issues,
    );
    issues.push(
      issue(
        'EVALUATOR_TRANSPORT_ERROR',
        'evaluator',
        'inconclusive',
        obligation.obligationId,
        `evaluator transport failed (${evidence.result.errorCode})`,
      ),
    );
  }
}

interface ExpectedArtifactReference {
  artifactId: string;
  artifactKind?: string;
  contentHash: string;
  byteLength?: number;
  relativePath?: string;
  producerKind?: ArtifactManifestEntry['producerKind'];
  collectorAttestationHash?: string;
}

function addArtifactReferenceIssues(
  artifactsById: ReadonlyMap<string, ArtifactManifestEntry>,
  expected: ExpectedArtifactReference,
  obligationId: string | null,
  issues: EvidenceIssue[],
): void {
  const artifact = artifactsById.get(expected.artifactId);
  if (artifact === undefined) {
    issues.push(
      issue(
        'ARTIFACT_REFERENCE_MISSING',
        'contract',
        'fail',
        obligationId,
        `referenced artifact ${expected.artifactId} is absent from the manifest`,
      ),
    );
    return;
  }
  if (
    artifact.contentHash !== expected.contentHash ||
    (expected.artifactKind !== undefined && artifact.artifactKind !== expected.artifactKind) ||
    (expected.byteLength !== undefined && artifact.byteLength !== expected.byteLength) ||
    (expected.relativePath !== undefined && artifact.relativePath !== expected.relativePath) ||
    (expected.producerKind !== undefined && artifact.producerKind !== expected.producerKind) ||
    (expected.collectorAttestationHash !== undefined &&
      artifact.collector.attestationHash !== expected.collectorAttestationHash)
  ) {
    issues.push(
      issue(
        'ARTIFACT_REFERENCE_MISMATCH',
        'contract',
        'fail',
        obligationId,
        `referenced artifact ${expected.artifactId} does not match the canonical manifest`,
      ),
    );
  }
}

function evidenceSubjectHash(
  identity: AttemptWorkspaceIdentity,
  obligations: readonly WorkflowProofObligation[],
  verificationPolicy: VerificationPolicySnapshot,
  changeManifest: ChangeManifest,
  providerProvenance: ProviderProvenance,
  artifactManifest: ArtifactManifest,
  deterministicEvidence: readonly DeterministicEvidence[],
  notApplicableDisposition: NotApplicableDisposition | null,
): `sha256:${string}` {
  // The evaluator challenge binds every pre-evaluation fact, while deliberately
  // excluding evaluator-produced artifacts/provenance and later integration to
  // avoid a temporal hash cycle. The final bundle hash still covers both.
  const producerProvenance = providerProvenance.entries.filter(
    (entry) => entry.purpose === 'producer',
  );
  const preEvaluatorArtifacts = artifactManifest.entries.filter(
    (entry) => entry.producerKind !== 'evaluator',
  );
  return versionedHash(EVIDENCE_SUBJECT_SCHEMA_VERSION, {
    schemaVersion: EVIDENCE_SUBJECT_SCHEMA_VERSION,
    identity,
    obligations: sortObligations(obligations),
    verificationPolicy,
    changeManifest,
    producerProvenance,
    preEvaluatorArtifacts,
    deterministicEvidence: sortEvidence(deterministicEvidence),
    notApplicableDisposition,
  });
}

function normalizeVerificationPolicy(
  policy: VerificationPolicySnapshot,
): VerificationPolicySnapshot {
  return {
    manifest: normalizePolicyManifest(policy.manifest),
    snapshotHash: policy.snapshotHash,
  };
}

function normalizePolicyManifest(manifest: VerificationPolicyManifest): VerificationPolicyManifest {
  return {
    ...manifest,
    commands: [...manifest.commands]
      .map((entry) => ({
        manifest: { ...entry.manifest, argv: [...entry.manifest.argv] },
        resolvedSpecHash: entry.resolvedSpecHash,
      }))
      .sort((left, right) =>
        compareStrings(left.manifest.commandPolicyId, right.manifest.commandPolicyId),
      ),
    paths: [...manifest.paths]
      .map((entry) => ({
        manifest: normalizePathPolicyManifest(entry.manifest),
        resolvedSpecHash: entry.resolvedSpecHash,
      }))
      .sort((left, right) =>
        compareStrings(left.manifest.pathPolicyId, right.manifest.pathPolicyId),
      ),
  };
}

function normalizePathPolicyManifest(manifest: PathPolicySpecManifest): PathPolicySpecManifest {
  return { ...manifest, allowedGlobs: sortStrings(manifest.allowedGlobs) };
}

function normalizeChangeManifest(manifest: ChangeManifest): ChangeManifest {
  return { ...normalizeChangeContent(manifest), manifestHash: manifest.manifestHash };
}

function normalizeChangeContent(content: ChangeManifestContent): ChangeManifestContent {
  return {
    ...content,
    changedPaths: sortStrings(content.changedPaths),
    untrackedPaths: sortStrings(content.untrackedPaths),
    outOfPolicyPaths: sortStrings(content.outOfPolicyPaths),
  };
}

function normalizeArtifactManifest(manifest: ArtifactManifest): ArtifactManifest {
  return { ...normalizeArtifactContent(manifest), manifestHash: manifest.manifestHash };
}

function normalizeArtifactContent(content: ArtifactManifestContent): ArtifactManifestContent {
  return {
    ...content,
    entries: [...content.entries].sort((left, right) =>
      compareStrings(left.artifactId, right.artifactId),
    ),
  };
}

function normalizeProviderProvenance(provenance: ProviderProvenance): ProviderProvenance {
  return { ...normalizeProviderManifest(provenance), manifestHash: provenance.manifestHash };
}

function normalizeProviderManifest(
  manifest: ProviderProvenanceManifest,
): ProviderProvenanceManifest {
  return {
    ...manifest,
    entries: [...manifest.entries].sort((left, right) =>
      compareStrings(left.providerInvocationId, right.providerInvocationId),
    ),
  };
}

function normalizeIntegrationSnapshot(snapshot: IntegrationSnapshot): IntegrationSnapshot {
  return { manifest: snapshot.manifest, snapshotHash: snapshot.snapshotHash };
}

function changeContent(manifest: ChangeManifest): ChangeManifestContent {
  const { manifestHash: _manifestHash, ...content } = manifest;
  return content;
}

function artifactContent(manifest: ArtifactManifest): ArtifactManifestContent {
  const { manifestHash: _manifestHash, ...content } = manifest;
  return content;
}

function providerContent(manifest: ProviderProvenance): ProviderProvenanceManifest {
  const { manifestHash: _manifestHash, ...content } = manifest;
  return content;
}

function sortObligations(
  obligations: readonly WorkflowProofObligation[],
): WorkflowProofObligation[] {
  return [...obligations].sort((left, right) =>
    compareStrings(
      `${left.obligationId}\0${left.kind}\0${canonicalJson(left)}`,
      `${right.obligationId}\0${right.kind}\0${canonicalJson(right)}`,
    ),
  );
}

function sortEvidence<T extends VerificationEvidence | DeterministicEvidence>(
  evidence: readonly T[],
): T[] {
  return [...evidence].sort((left, right) =>
    compareStrings(
      `${left.obligationId}\0${left.kind}\0${canonicalJson(left)}`,
      `${right.obligationId}\0${right.kind}\0${canonicalJson(right)}`,
    ),
  );
}

function sortIssues(issues: readonly EvidenceIssue[]): EvidenceIssue[] {
  return [...issues].sort((left, right) =>
    compareStrings(
      `${left.obligationId ?? ''}\0${left.code}\0${left.detail}`,
      `${right.obligationId ?? ''}\0${right.code}\0${right.detail}`,
    ),
  );
}

function sortStrings(values: readonly string[]): string[] {
  return [...values].sort(compareStrings);
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function groupByObligationId<T extends { readonly obligationId: string }>(
  entries: readonly T[],
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const entry of entries) {
    const current = grouped.get(entry.obligationId);
    if (current === undefined) grouped.set(entry.obligationId, [entry]);
    else current.push(entry);
  }
  return grouped;
}

function addRepeatedValueIssues<T>(
  entries: readonly T[],
  select: (entry: T) => string,
  code: Extract<
    EvidenceIssueCode,
    | 'DUPLICATE_EVALUATION_ID'
    | 'DUPLICATE_EVALUATOR_INVOCATION'
    | 'DUPLICATE_EVALUATOR_INVOCATION_SNAPSHOT'
  >,
  label: string,
  issues: EvidenceIssue[],
): void {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const entry of entries) {
    const value = select(entry);
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  for (const value of sortStrings([...repeated])) {
    issues.push(
      issue(code, 'evaluator', 'fail', null, `${label} ${value} is reused across verdicts`),
    );
  }
}

function issue(
  code: EvidenceIssueCode,
  source: EvidenceIssue['source'],
  disposition: EvidenceIssue['disposition'],
  obligationId: string | null,
  detail: string,
): EvidenceIssue {
  return { code, source, disposition, obligationId, detail };
}

function versionedHash(version: string, value: unknown): `sha256:${string}` {
  return sha256Id(`${version}\0${canonicalJson(value)}`);
}

function isExportSafeRelativePath(value: string): boolean {
  return (
    !value.includes('\0') &&
    !value.includes('\\') &&
    !posix.isAbsolute(value) &&
    posix.normalize(value) === value &&
    value !== '..' &&
    !value.startsWith('../')
  );
}

function isSafeExportGlob(value: string): boolean {
  if (value.includes('\0') || value.includes('\\') || posix.isAbsolute(value)) return false;
  const segments = value.split('/');
  return (
    segments.length > 0 &&
    segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
  );
}

function matchesExportGlob(glob: string, value: string): boolean {
  let expression = '^';
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    const next = glob[index + 1];
    if (character === '*' && next === '*') {
      const followedBySlash = glob[index + 2] === '/';
      expression += followedBySlash ? '(?:.*/)?' : '.*';
      index += followedBySlash ? 2 : 1;
    } else if (character === '*') {
      expression += '[^/]*';
    } else if (character === '?') {
      expression += '[^/]';
    } else {
      expression += escapeRegExp(character ?? '');
    }
  }
  return new RegExp(`${expression}$`, 'u').test(value);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function addDuplicateIssues(
  values: readonly string[],
  context: z.core.$RefinementCtx<unknown>,
  path: PropertyKey[],
  label: string,
): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      context.addIssue({ code: 'custom', path, message: `duplicate ${label}: ${value}` });
    }
    seen.add(value);
  }
}

function parseOrThrow<T>(
  schema: z.ZodType<T>,
  input: unknown,
  code: Extract<EvidenceBundleErrorCode, 'EVIDENCE_INPUT_INVALID' | 'EVIDENCE_BUNDLE_INVALID'>,
): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new EvidenceBundleContractError(
    code,
    parsed.error.issues.map(
      (entry) => `${entry.path.map(String).join('.') || '<root>'}: ${entry.message}`,
    ),
  );
}
