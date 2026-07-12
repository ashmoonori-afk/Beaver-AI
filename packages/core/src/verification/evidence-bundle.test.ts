import { describe, expect, it } from 'vitest';

import { sha256Id } from '../workflow/canonical-json.js';
import type { WorkflowProofObligation } from '../workflow/schema.js';

import {
  assertEvidenceBundlePass,
  createEvidenceBundle,
  deriveArtifactManifestHash,
  deriveChangeManifestHash,
  deriveCollectorAttestationHash,
  deriveCommandSpecHash,
  deriveEvaluatorObligationSubjectHash,
  deriveEvaluatorSnapshotHash,
  deriveEvidenceSubjectHash,
  deriveGitSnapshotHash,
  deriveIntegrationSnapshotHash,
  deriveObligationHash,
  deriveObligationsHash,
  derivePathPolicySpecHash,
  deriveProviderProvenanceHash,
  deriveVerificationPolicySnapshotHash,
  deriveWorkspaceRecordHash,
  EvidenceBundleContractError,
  verifyEvidenceBundle,
  type ArtifactEvidence,
  type ArtifactManifest,
  type ArtifactManifestEntry,
  type AttemptWorkspaceIdentity,
  type ChangeManifest,
  type CommandEvidence,
  type CommandPolicySpec,
  type DeterministicEvidence,
  type EvaluatorEvidence,
  type EvaluatorSnapshotManifest,
  type GitSnapshot,
  type IntegrationSnapshot,
  type NotApplicableDisposition,
  type PathPolicySpec,
  type ProviderProvenance,
  type ProviderProvenanceEntry,
  type VerificationEvidence,
  type VerificationPolicySnapshot,
  type WorkspaceIdentity,
} from './evidence-bundle.js';

function digest(value: string): `sha256:${string}` {
  return sha256Id(value);
}

function oid(character: string): string {
  return character.repeat(40);
}

const DEFAULT_OBLIGATIONS: WorkflowProofObligation[] = [
  {
    kind: 'command',
    obligationId: 'verify-tests',
    commandPolicyId: 'test-policy',
    expectedExitCode: 0,
  },
  {
    kind: 'artifact',
    obligationId: 'verify-report',
    artifactKind: 'test-report',
    pathPolicyId: 'workspace-output',
  },
  {
    kind: 'evaluator',
    obligationId: 'verify-quality',
    statement: 'The change satisfies the acceptance criteria.',
    evaluatorRole: 'reviewer',
  },
];

interface FixtureInput {
  identity: AttemptWorkspaceIdentity;
  obligations: WorkflowProofObligation[];
  verificationPolicy: VerificationPolicySnapshot;
  changeManifest: ChangeManifest;
  providerProvenance: ProviderProvenance;
  artifactManifest: ArtifactManifest;
  integration?: IntegrationSnapshot | null;
  evidence: VerificationEvidence[];
  notApplicableDisposition?: NotApplicableDisposition | null;
}

interface Fixture {
  input: FixtureInput;
  deterministicEvidence: DeterministicEvidence[];
}

interface FixtureOptions {
  noDiff?: boolean;
  pathMinArtifacts?: number;
}

function commandSpec(): CommandPolicySpec {
  const manifest = {
    schemaVersion: 'beaver.command-spec/v1' as const,
    commandPolicyId: 'test-policy',
    argv: ['pnpm', 'test'],
    cwd: '.',
    timeoutMs: 120_000,
    outputCapBytes: 8_192,
  };
  return { manifest, resolvedSpecHash: deriveCommandSpecHash(manifest) };
}

function pathSpec(minArtifacts = 1): PathPolicySpec {
  const manifest = {
    schemaVersion: 'beaver.path-policy/v1' as const,
    pathPolicyId: 'workspace-output',
    allowedGlobs: ['reports/**'],
    minArtifacts,
    maxArtifacts: 2,
  };
  return { manifest, resolvedSpecHash: derivePathPolicySpecHash(manifest) };
}

function verificationPolicy(minArtifacts = 1): VerificationPolicySnapshot {
  const manifest = {
    schemaVersion: 'beaver.verification-policy/v1' as const,
    policyId: 'project-verification',
    policyVersion: '1.0.0',
    commands: [commandSpec()],
    paths: [pathSpec(minArtifacts)],
  };
  return { manifest, snapshotHash: deriveVerificationPolicySnapshotHash(manifest) };
}

function workspaceIdentity(): WorkspaceIdentity {
  const manifest = {
    schemaVersion: 'beaver.workspace-identity/v1' as const,
    workspaceId: 'workspace-1',
    generation: 3,
    pathFlavor: 'posix' as const,
    rootRealpathHash: digest('/repo/.beaver/worktrees/attempt-1'),
  };
  return { manifest, recordHash: deriveWorkspaceRecordHash(manifest) };
}

function gitSnapshot(noDiff = false): GitSnapshot {
  const manifest = {
    schemaVersion: 'beaver.git-snapshot/v1' as const,
    base: { commit: oid('a'), tree: oid('b') },
    head: {
      commit: noDiff ? oid('a') : oid('c'),
      tree: noDiff ? oid('b') : oid('d'),
    },
  };
  return { manifest, snapshotHash: deriveGitSnapshotHash(manifest) };
}

function identityFor(
  obligations: readonly WorkflowProofObligation[],
  policy: VerificationPolicySnapshot,
  git: GitSnapshot,
): AttemptWorkspaceIdentity {
  return {
    workflowVersionId: 'workflow-version-1',
    irHash: digest('workflow-ir'),
    runId: 'run-1',
    executionId: 'execution-1',
    nodeRunId: 'node-run-1',
    nodeKey: 'build',
    nodeSpecHash: digest('compiled-node-spec'),
    obligationsHash: deriveObligationsHash(obligations),
    policySnapshotHash: policy.snapshotHash,
    attemptId: 'attempt-1',
    attemptOrdinal: 1,
    attemptIdempotencyKey: 'attempt-key-1',
    attemptLeaseEpoch: 4,
    workspace: workspaceIdentity(),
    gitSnapshot: git,
  };
}

interface ArtifactOptions {
  artifactId: string;
  artifactKind: string;
  producerKind: ArtifactManifestEntry['producerKind'];
  contentHash: `sha256:${string}`;
  byteLength: number;
  relativePath?: string | null;
}

function artifactEntry(
  identity: AttemptWorkspaceIdentity,
  options: ArtifactOptions,
): ArtifactManifestEntry {
  const relativePath = options.relativePath ?? null;
  const attestationManifest = {
    schemaVersion: 'beaver.collector-attestation/v1' as const,
    collectorId: 'trusted-host-collector',
    collectorVersion: '1.0.0',
    sourceKind: options.producerKind,
    workspaceId: identity.workspace.manifest.workspaceId,
    workspaceGeneration: identity.workspace.manifest.generation,
    workspaceRecordHash: identity.workspace.recordHash,
    artifactId: options.artifactId,
    relativePath,
    observedRealpathHash: relativePath === null ? null : digest(`realpath:${relativePath}`),
    contentHash: options.contentHash,
    byteLength: options.byteLength,
  };
  return {
    artifactId: options.artifactId,
    artifactKind: options.artifactKind,
    producerKind: options.producerKind,
    contentHash: options.contentHash,
    byteLength: options.byteLength,
    relativePath,
    collector: {
      manifest: attestationManifest,
      attestationHash: deriveCollectorAttestationHash(attestationManifest),
    },
  };
}

function artifactManifest(entries: ArtifactManifestEntry[]): ArtifactManifest {
  const content = {
    schemaVersion: 'beaver.artifact-manifest/v1' as const,
    entries,
  };
  return { ...content, manifestHash: deriveArtifactManifestHash(content) };
}

function providerProvenance(entries: ProviderProvenanceEntry[]): ProviderProvenance {
  const manifest = {
    schemaVersion: 'beaver.provider-provenance/v1' as const,
    entries,
  };
  return { ...manifest, manifestHash: deriveProviderProvenanceHash(manifest) };
}

function changeManifest(
  noDiff: boolean,
  diffArtifact: ArtifactManifestEntry | undefined,
): ChangeManifest {
  const content = noDiff
    ? {
        schemaVersion: 'beaver.change-manifest/v1' as const,
        change: { kind: 'no-diff' as const, reasonCode: 'verified-no-op' as const },
        changedPaths: [],
        untrackedPaths: [],
        outOfPolicyPaths: [],
      }
    : {
        schemaVersion: 'beaver.change-manifest/v1' as const,
        change: {
          kind: 'diff' as const,
          diffArtifactId: diffArtifact?.artifactId ?? 'missing-diff',
          diffHash: diffArtifact?.contentHash ?? digest('missing-diff'),
          diffByteLength: diffArtifact?.byteLength ?? 0,
        },
        changedPaths: ['src/feature.ts'],
        untrackedPaths: ['reports/test.json'],
        outOfPolicyPaths: [],
      };
  return { ...content, manifestHash: deriveChangeManifestHash(content) };
}

function makeFixture(
  obligationsInput: readonly WorkflowProofObligation[] = DEFAULT_OBLIGATIONS,
  options: FixtureOptions = {},
): Fixture {
  const obligations = [...structuredClone(obligationsInput)];
  const policy = verificationPolicy(options.pathMinArtifacts ?? 1);
  const git = gitSnapshot(options.noDiff ?? false);
  const identity = identityFor(obligations, policy, git);
  const entries: ArtifactManifestEntry[] = [];
  const deterministicEvidence: DeterministicEvidence[] = [];

  let diffArtifact: ArtifactManifestEntry | undefined;
  if (!options.noDiff) {
    diffArtifact = artifactEntry(identity, {
      artifactId: 'git-diff-artifact',
      artifactKind: 'git-diff',
      producerKind: 'git-diff',
      contentHash: digest('full-git-diff'),
      byteLength: 1_024,
    });
    entries.push(diffArtifact);
  }

  const producerTranscript = artifactEntry(identity, {
    artifactId: 'producer-transcript',
    artifactKind: 'provider-transcript',
    producerKind: 'provider',
    contentHash: digest('producer-transcript'),
    byteLength: 300,
  });
  entries.push(producerTranscript);

  for (const obligation of obligations) {
    if (obligation.kind === 'command') {
      const stdout = artifactEntry(identity, {
        artifactId: `stdout-${obligation.obligationId}`,
        artifactKind: 'command-stdout',
        producerKind: 'command-runner',
        contentHash: digest(`${obligation.obligationId}:stdout`),
        byteLength: 120,
      });
      const stderr = artifactEntry(identity, {
        artifactId: `stderr-${obligation.obligationId}`,
        artifactKind: 'command-stderr',
        producerKind: 'command-runner',
        contentHash: digest(`${obligation.obligationId}:stderr`),
        byteLength: 0,
      });
      const full = artifactEntry(identity, {
        artifactId: `full-output-${obligation.obligationId}`,
        artifactKind: 'command-output',
        producerKind: 'command-runner',
        contentHash: digest(`${obligation.obligationId}:full-output`),
        byteLength: 120,
      });
      entries.push(stdout, stderr, full);
      const spec = policy.manifest.commands[0];
      if (spec === undefined) throw new Error('command policy fixture is missing');
      deterministicEvidence.push({
        kind: 'command',
        obligationId: obligation.obligationId,
        commandPolicyId: spec.manifest.commandPolicyId,
        resolvedSpecHash: spec.resolvedSpecHash,
        argv: [...spec.manifest.argv],
        cwd: spec.manifest.cwd,
        timeoutMs: spec.manifest.timeoutMs,
        outputCapBytes: spec.manifest.outputCapBytes,
        result: {
          status: 'completed',
          exitCode: 0,
          output: {
            stdout: {
              artifactId: stdout.artifactId,
              digest: stdout.contentHash,
              byteLength: stdout.byteLength,
              truncated: false,
            },
            stderr: {
              artifactId: stderr.artifactId,
              digest: stderr.contentHash,
              byteLength: stderr.byteLength,
              truncated: false,
            },
            fullOutputArtifactId: full.artifactId,
            fullOutputDigest: full.contentHash,
            fullOutputByteLength: full.byteLength,
          },
        },
      });
    } else if (obligation.kind === 'artifact') {
      const report = artifactEntry(identity, {
        artifactId: `artifact-${obligation.obligationId}`,
        artifactKind: obligation.artifactKind,
        producerKind: 'workspace-collector',
        contentHash: digest(`${obligation.obligationId}:content`),
        byteLength: 512,
        relativePath: 'reports/test.json',
      });
      entries.push(report);
      const spec = policy.manifest.paths[0];
      if (spec === undefined) throw new Error('path policy fixture is missing');
      deterministicEvidence.push({
        kind: 'artifact',
        obligationId: obligation.obligationId,
        artifactId: report.artifactId,
        artifactKind: report.artifactKind,
        pathPolicyId: spec.manifest.pathPolicyId,
        resolvedSpecHash: spec.resolvedSpecHash,
        relativePath: report.relativePath ?? 'missing',
        declaredDigest: report.contentHash,
        observedDigest: report.contentHash,
        declaredByteLength: report.byteLength,
        observedByteLength: report.byteLength,
        collectorAttestationHash: report.collector.attestationHash,
      });
    }
  }

  const evaluatorObligations = obligations.filter(
    (entry): entry is Extract<WorkflowProofObligation, { kind: 'evaluator' }> =>
      entry.kind === 'evaluator',
  );
  const evaluatorArtifacts = new Map<
    string,
    { transcript: ArtifactManifestEntry; rationale: ArtifactManifestEntry }
  >();
  const evaluatorProviders: ProviderProvenanceEntry[] = [];
  for (const obligation of evaluatorObligations) {
    const transcript = artifactEntry(identity, {
      artifactId: `evaluator-transcript-${obligation.obligationId}`,
      artifactKind: 'evaluator-transcript',
      producerKind: 'evaluator',
      contentHash: digest(`${obligation.obligationId}:evaluator-transcript`),
      byteLength: 240,
    });
    const rationale = artifactEntry(identity, {
      artifactId: `evaluator-rationale-${obligation.obligationId}`,
      artifactKind: 'evaluator-rationale',
      producerKind: 'evaluator',
      contentHash: digest(`${obligation.obligationId}:rationale`),
      byteLength: 180,
    });
    entries.push(transcript, rationale);
    evaluatorArtifacts.set(obligation.obligationId, { transcript, rationale });
    evaluatorProviders.push({
      purpose: 'evaluator',
      providerInvocationId: `evaluator-invocation-${obligation.obligationId}`,
      invocationSnapshotHash: digest(`${obligation.obligationId}:invocation-snapshot`),
      routeSnapshotHash: digest(`${obligation.obligationId}:route`),
      promptSnapshotHash: digest(`${obligation.obligationId}:prompt`),
      contextSnapshotHash: digest(`${obligation.obligationId}:context`),
      harnessSnapshotHash: digest(`${obligation.obligationId}:harness`),
      policySnapshotHash: policy.snapshotHash,
      requestedProvider: 'anthropic',
      requestedModel: 'claude-frontier',
      observedProvider: 'anthropic',
      observedModel: 'claude-frontier-20260701',
      transcriptArtifactId: transcript.artifactId,
      transcriptHash: transcript.contentHash,
    });
  }

  const producerProvider: ProviderProvenanceEntry = {
    purpose: 'producer',
    providerInvocationId: 'producer-invocation-1',
    invocationSnapshotHash: digest('producer-invocation-snapshot'),
    routeSnapshotHash: digest('producer-route'),
    promptSnapshotHash: digest('producer-prompt'),
    contextSnapshotHash: digest('producer-context'),
    harnessSnapshotHash: digest('producer-harness'),
    policySnapshotHash: policy.snapshotHash,
    requestedProvider: 'openai',
    requestedModel: 'gpt-frontier',
    observedProvider: 'openai',
    observedModel: 'gpt-frontier-20260701',
    transcriptArtifactId: producerTranscript.artifactId,
    transcriptHash: producerTranscript.contentHash,
  };
  const provenance = providerProvenance([producerProvider, ...evaluatorProviders]);
  const artifacts = artifactManifest(entries);
  const changes = changeManifest(options.noDiff ?? false, diffArtifact);
  const subjectHash = deriveEvidenceSubjectHash({
    identity,
    obligations,
    verificationPolicy: policy,
    changeManifest: changes,
    providerProvenance: provenance,
    artifactManifest: artifacts,
    deterministicEvidence,
  });

  const evaluatorEvidence: EvaluatorEvidence[] = evaluatorObligations.map((obligation) => {
    const provider = evaluatorProviders.find(
      (entry) => entry.providerInvocationId === `evaluator-invocation-${obligation.obligationId}`,
    );
    const artifactsForEvaluator = evaluatorArtifacts.get(obligation.obligationId);
    if (provider === undefined || artifactsForEvaluator === undefined) {
      throw new Error('evaluator fixture is incomplete');
    }
    const manifest: EvaluatorSnapshotManifest = {
      schemaVersion: 'beaver.evaluator-snapshot/v1',
      evaluatorId: 'structured-reviewer',
      evaluatorVersion: '1.0.0',
      evaluationId: `evaluation-${obligation.obligationId}`,
      providerInvocationId: provider.providerInvocationId,
      invocationSnapshotHash: provider.invocationSnapshotHash,
      requestedProvider: provider.requestedProvider,
      observedProvider: provider.observedProvider,
      requestedModel: provider.requestedModel,
      observedModel: provider.observedModel,
      routeSnapshotHash: provider.routeSnapshotHash,
      promptSnapshotHash: provider.promptSnapshotHash,
      contextSnapshotHash: provider.contextSnapshotHash,
      harnessSnapshotHash: provider.harnessSnapshotHash,
      policySnapshotHash: provider.policySnapshotHash,
      targetObligationHash: deriveObligationHash(obligation),
      evidenceSubjectHash: subjectHash,
    };
    return {
      kind: 'evaluator',
      obligationId: obligation.obligationId,
      evaluationId: manifest.evaluationId,
      providerInvocationId: manifest.providerInvocationId,
      invocationSnapshotHash: manifest.invocationSnapshotHash,
      evidenceSubjectHash: subjectHash,
      obligationSubjectHash: deriveEvaluatorObligationSubjectHash({
        evidenceSubjectHash: subjectHash,
        obligation,
      }),
      snapshot: { manifest, snapshotHash: deriveEvaluatorSnapshotHash(manifest) },
      result: {
        status: 'completed',
        verdict: 'pass',
        rationaleArtifactId: artifactsForEvaluator.rationale.artifactId,
        rationaleDigest: artifactsForEvaluator.rationale.contentHash,
      },
    };
  });

  return {
    input: {
      identity,
      obligations,
      verificationPolicy: policy,
      changeManifest: changes,
      providerProvenance: provenance,
      artifactManifest: artifacts,
      evidence: [...deterministicEvidence, ...evaluatorEvidence],
    },
    deterministicEvidence,
  };
}

function recomputeChangeHash(manifest: ChangeManifest): void {
  const { manifestHash: _manifestHash, ...content } = manifest;
  manifest.manifestHash = deriveChangeManifestHash(content);
}

function recomputeArtifactManifestHash(manifest: ArtifactManifest): void {
  const { manifestHash: _manifestHash, ...content } = manifest;
  manifest.manifestHash = deriveArtifactManifestHash(content);
}

function recomputeProviderHash(provenance: ProviderProvenance): void {
  const { manifestHash: _manifestHash, ...manifest } = provenance;
  provenance.manifestHash = deriveProviderProvenanceHash(manifest);
}

describe('EvidenceBundle v1 proof boundary', () => {
  it('creates, freezes, verifies, and asserts a fully pinned passing bundle', () => {
    const fixture = makeFixture();
    const bundle = createEvidenceBundle(fixture.input);

    expect(bundle.verdict).toBe('pass');
    expect(bundle.issues).toEqual([]);
    expect(bundle.bundleHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(verifyEvidenceBundle(bundle)).toEqual(bundle);
    expect(assertEvidenceBundlePass(bundle)).toEqual(bundle);
    expect(Object.isFrozen(bundle)).toBe(true);
    expect(Object.isFrozen(bundle.identity.workspace.manifest)).toBe(true);
    expect(Object.isFrozen(bundle.artifactManifest.entries)).toBe(true);
  });

  it('rejects a policy-id spoof that substitutes true for the exact required command', () => {
    const fixture = makeFixture();
    const command = fixture.input.evidence.find(
      (entry): entry is CommandEvidence => entry.kind === 'command',
    );
    if (command === undefined) throw new Error('command fixture is missing');
    command.argv = ['true'];

    const bundle = createEvidenceBundle(fixture.input);
    expect(bundle.verdict).toBe('fail');
    expect(bundle.issues.map((entry) => entry.code)).toContain('COMMAND_POLICY_MISMATCH');
  });

  it('fails an artifact that is lexically safe but outside the pinned path glob', () => {
    const fixture = makeFixture();
    const artifact = fixture.input.evidence.find(
      (entry): entry is ArtifactEvidence => entry.kind === 'artifact',
    );
    if (artifact === undefined) throw new Error('artifact fixture is missing');
    artifact.relativePath = 'private/secret.json';

    const bundle = createEvidenceBundle(fixture.input);
    expect(bundle.verdict).toBe('fail');
    expect(bundle.issues.map((entry) => entry.code)).toContain('ARTIFACT_PATH_OUTSIDE_POLICY');
  });

  it('rejects traversal-shaped export paths before bundle analysis', () => {
    const fixture = makeFixture();
    const artifact = fixture.input.evidence.find(
      (entry): entry is ArtifactEvidence => entry.kind === 'artifact',
    );
    if (artifact === undefined) throw new Error('artifact fixture is missing');
    artifact.relativePath = '../secret.json';

    expect(() => createEvidenceBundle(fixture.input)).toThrowError(
      expect.objectContaining({ code: 'EVIDENCE_INPUT_INVALID' }),
    );
  });

  it('binds artifact observations to the persisted workspace generation and collector', () => {
    const fixture = makeFixture();
    const workspaceArtifact = fixture.input.artifactManifest.entries.find(
      (entry) => entry.producerKind === 'workspace-collector',
    );
    if (workspaceArtifact === undefined) throw new Error('workspace artifact is missing');
    workspaceArtifact.collector.manifest.workspaceGeneration += 1;
    workspaceArtifact.collector.attestationHash = deriveCollectorAttestationHash(
      workspaceArtifact.collector.manifest,
    );
    recomputeArtifactManifestHash(fixture.input.artifactManifest);

    const bundle = createEvidenceBundle(fixture.input);
    expect(bundle.verdict).toBe('fail');
    expect(bundle.issues.map((entry) => entry.code)).toContain('COLLECTOR_ATTESTATION_MISMATCH');
  });

  it('hard-fails an out-of-policy changed path before evaluator pass can override it', () => {
    const fixture = makeFixture();
    fixture.input.changeManifest.outOfPolicyPaths.push('private/secret.env');
    recomputeChangeHash(fixture.input.changeManifest);

    const bundle = createEvidenceBundle(fixture.input);
    expect(bundle.verdict).toBe('fail');
    expect(bundle.issues.map((entry) => entry.code)).toContain('OUT_OF_POLICY_CHANGE');
  });

  it('treats missing deterministic evidence as fail and missing evaluator evidence as inconclusive', () => {
    const deterministicMissing = makeFixture();
    deterministicMissing.input.evidence = deterministicMissing.input.evidence.filter(
      (entry) => entry.kind !== 'command',
    );
    const deterministicBundle = createEvidenceBundle(deterministicMissing.input);

    const evaluatorMissing = makeFixture();
    evaluatorMissing.input.evidence = evaluatorMissing.input.evidence.filter(
      (entry) => entry.kind !== 'evaluator',
    );
    const evaluatorBundle = createEvidenceBundle(evaluatorMissing.input);

    expect(deterministicBundle.verdict).toBe('fail');
    expect(evaluatorBundle.verdict).toBe('inconclusive');
    expect(evaluatorBundle.issues).toContainEqual(
      expect.objectContaining({
        code: 'MISSING_EVIDENCE',
        disposition: 'inconclusive',
        obligationId: 'verify-quality',
      }),
    );
  });

  it('blocks a copied evaluator verdict reused for a different acceptance obligation', () => {
    const obligations = [
      ...DEFAULT_OBLIGATIONS,
      {
        kind: 'evaluator' as const,
        obligationId: 'verify-security',
        statement: 'No policy boundary is bypassed.',
        evaluatorRole: 'reviewer' as const,
      },
    ];
    const fixture = makeFixture(obligations);
    const evaluators = fixture.input.evidence.filter(
      (entry): entry is EvaluatorEvidence => entry.kind === 'evaluator',
    );
    const first = evaluators[0];
    const second = evaluators[1];
    if (first === undefined || second === undefined)
      throw new Error('evaluator fixtures are missing');
    const copied = structuredClone(first);
    copied.obligationId = second.obligationId;
    fixture.input.evidence = fixture.input.evidence.map((entry) =>
      entry === second ? copied : entry,
    );

    const bundle = createEvidenceBundle(fixture.input);
    expect(bundle.verdict).toBe('fail');
    expect(bundle.issues.map((entry) => entry.code)).toEqual(
      expect.arrayContaining([
        'DUPLICATE_EVALUATION_ID',
        'DUPLICATE_EVALUATOR_INVOCATION',
        'DUPLICATE_EVALUATOR_INVOCATION_SNAPSHOT',
        'EVALUATOR_OBLIGATION_MISMATCH',
      ]),
    );
  });

  it('never passes a completed evaluator without an observed pinned model', () => {
    const fixture = makeFixture();
    const evaluator = fixture.input.evidence.find(
      (entry): entry is EvaluatorEvidence => entry.kind === 'evaluator',
    );
    if (evaluator === undefined) throw new Error('evaluator fixture is missing');
    evaluator.snapshot.manifest.observedModel = null;
    evaluator.snapshot.manifest.observedProvider = null;
    evaluator.snapshot.snapshotHash = deriveEvaluatorSnapshotHash(evaluator.snapshot.manifest);
    const provider = fixture.input.providerProvenance.entries.find(
      (entry) => entry.providerInvocationId === evaluator.providerInvocationId,
    );
    if (provider === undefined) throw new Error('evaluator provider fixture is missing');
    provider.observedModel = null;
    provider.observedProvider = null;
    recomputeProviderHash(fixture.input.providerProvenance);

    const bundle = createEvidenceBundle(fixture.input);
    expect(bundle.verdict).toBe('inconclusive');
    expect(bundle.issues.map((entry) => entry.code)).toContain('EVALUATOR_OBSERVED_MODEL_MISSING');
  });

  it('requires a typed compiled disposition and matching obligation hash for zero obligations', () => {
    const missing = makeFixture([], { noDiff: true });
    const missingBundle = createEvidenceBundle(missing.input);

    const explicit = makeFixture([], { noDiff: true });
    explicit.input.notApplicableDisposition = {
      schemaVersion: 'beaver.not-applicable/v1',
      kind: 'compiled-not-applicable',
      reasonCode: 'control-node',
      nodeSpecHash: explicit.input.identity.nodeSpecHash,
      obligationsHash: explicit.input.identity.obligationsHash,
    };
    const explicitBundle = createEvidenceBundle(explicit.input);

    const mismatched = makeFixture([], { noDiff: true });
    mismatched.input.notApplicableDisposition = {
      schemaVersion: 'beaver.not-applicable/v1',
      kind: 'compiled-not-applicable',
      reasonCode: 'control-node',
      nodeSpecHash: digest('different-node'),
      obligationsHash: mismatched.input.identity.obligationsHash,
    };
    const mismatchedBundle = createEvidenceBundle(mismatched.input);

    expect(missingBundle.verdict).toBe('fail');
    expect(explicitBundle.verdict).toBe('pass');
    expect(mismatchedBundle.verdict).toBe('fail');
    expect(mismatchedBundle.issues.map((entry) => entry.code)).toContain(
      'NOT_APPLICABLE_DISPOSITION_MISMATCH',
    );
  });

  it('enforces artifact cardinality from the resolved path policy', () => {
    const fixture = makeFixture(DEFAULT_OBLIGATIONS, { pathMinArtifacts: 2 });
    const bundle = createEvidenceBundle(fixture.input);

    expect(bundle.verdict).toBe('fail');
    expect(bundle.issues.map((entry) => entry.code)).toContain('ARTIFACT_CARDINALITY_MISMATCH');
  });

  it('rejects an inconsistent typed no-diff even when its hash is recomputed', () => {
    const fixture = makeFixture([], { noDiff: true });
    fixture.input.notApplicableDisposition = {
      schemaVersion: 'beaver.not-applicable/v1',
      kind: 'compiled-not-applicable',
      reasonCode: 'control-node',
      nodeSpecHash: fixture.input.identity.nodeSpecHash,
      obligationsHash: fixture.input.identity.obligationsHash,
    };
    fixture.input.changeManifest.changedPaths.push('src/unexpected.ts');
    recomputeChangeHash(fixture.input.changeManifest);

    const bundle = createEvidenceBundle(fixture.input);
    expect(bundle.verdict).toBe('fail');
    expect(bundle.issues.map((entry) => entry.code)).toContain('CHANGE_MANIFEST_INCONSISTENT');
  });

  it('binds optional integration state to its committed effect receipt', () => {
    const fixture = makeFixture();
    const manifest = {
      schemaVersion: 'beaver.integration-snapshot/v1' as const,
      before: { commit: oid('e'), tree: oid('f') },
      after: { commit: oid('1'), tree: oid('2') },
      effectReceipt: {
        effectReceiptId: 'effect-receipt-1',
        effectKey: 'integrate-run-1-build',
        effectType: 'git-integrate' as const,
        payloadHash: digest('integration-payload'),
        status: 'COMMITTED' as const,
        externalId: 'merge-commit-1',
      },
    };
    fixture.input.integration = {
      manifest,
      snapshotHash: deriveIntegrationSnapshotHash(manifest),
    };
    expect(createEvidenceBundle(fixture.input).verdict).toBe('pass');

    fixture.input.integration.manifest.effectReceipt.payloadHash = digest('tampered-payload');
    const tampered = createEvidenceBundle(fixture.input);
    expect(tampered.verdict).toBe('fail');
    expect(tampered.issues.map((entry) => entry.code)).toContain(
      'INTEGRATION_SNAPSHOT_HASH_MISMATCH',
    );
  });

  it('detects a byte-level semantic mutation after bundle creation', () => {
    const fixture = makeFixture();
    const bundle = createEvidenceBundle(fixture.input);
    const tampered = structuredClone(bundle);
    tampered.identity.attemptLeaseEpoch += 1;

    expect(() => verifyEvidenceBundle(tampered)).toThrowError(
      expect.objectContaining({ code: 'EVIDENCE_BUNDLE_TAMPERED' }),
    );
  });

  it('is metamorphic under obligation, evidence, policy, provenance, and artifact ordering', () => {
    const fixture = makeFixture();
    const forward = createEvidenceBundle(fixture.input);
    const reversedInput = structuredClone(fixture.input);
    reversedInput.obligations.reverse();
    reversedInput.evidence.reverse();
    reversedInput.verificationPolicy.manifest.commands.reverse();
    reversedInput.verificationPolicy.manifest.paths.reverse();
    reversedInput.providerProvenance.entries.reverse();
    reversedInput.artifactManifest.entries.reverse();

    const reversed = createEvidenceBundle(reversedInput);
    expect(reversed.bundleHash).toBe(forward.bundleHash);
    expect(reversed).toEqual(forward);
  });

  it('rejects malformed bundle schemas before integrity verification', () => {
    expect(() => verifyEvidenceBundle({ schemaVersion: 'beaver.evidence-bundle/v1' })).toThrowError(
      expect.objectContaining({
        name: EvidenceBundleContractError.name,
        code: 'EVIDENCE_BUNDLE_INVALID',
      }),
    );
  });
});
