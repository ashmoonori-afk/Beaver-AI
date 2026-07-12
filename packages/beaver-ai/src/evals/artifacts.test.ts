import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  calculateDeterministicOutcomeSemanticDigest,
  DETERMINISTIC_OUTCOME_ARTIFACT_SPEC_VERSION,
  DeterministicOutcomeArtifactPayloadV1Schema,
  readSafeArtifact,
  writeSafeArtifact,
} from './artifacts.js';

const temporaryDirectories: string[] = [];

async function temporaryRoot(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  temporaryDirectories.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

const CREATED_AT = '2026-07-13T00:00:00.000Z';

function completedOutcomePayload() {
  const content = {
    specVersion: DETERMINISTIC_OUTCOME_ARTIFACT_SPEC_VERSION,
    outcome: 'completed',
    targetInputDigest: `sha256:${'1'.repeat(64)}`,
    evaluatorCaseDigest: `sha256:${'2'.repeat(64)}`,
    stdoutDigest: `sha256:${'3'.repeat(64)}`,
    stderrDigest: `sha256:${'4'.repeat(64)}`,
    stdoutBytes: 128,
    stderrBytes: 0,
    exitCode: 0,
    signal: null,
    termination: {
      reason: 'none',
      scope: 'none',
      termSignalSent: false,
      killSignalSent: false,
      observedScopeTerminated: true,
    },
    failureCode: null,
    receipt: {
      inputDigest: `sha256:${'5'.repeat(64)}`,
      observationDigest: `sha256:${'6'.repeat(64)}`,
      receiptDigest: `sha256:${'7'.repeat(64)}`,
    },
  } as const;
  return {
    ...content,
    semanticOutcomeDigest: calculateDeterministicOutcomeSemanticDigest(content),
  } as const;
}

describe('canonical objective-eval artifact store', () => {
  it('atomically stores and verifies a canonical metadata-only artifact', async () => {
    const root = await temporaryRoot('beaver-eval-artifact-');
    const reference = await writeSafeArtifact({
      rootDirectory: root,
      artifactType: 'deterministic-target-outcome',
      createdAt: CREATED_AT,
      payload: completedOutcomePayload(),
    });
    const result = await readSafeArtifact(
      root,
      reference,
      DeterministicOutcomeArtifactPayloadV1Schema,
    );

    expect(result.payload.outcome).toBe('completed');
    expect(result.envelope.redaction).toMatchObject({
      rawSecretsPresent: false,
      rawCredentialsPresent: false,
      rawPromptsPresent: false,
      rawToolBodiesPresent: false,
    });
  });

  it('rejects arbitrary payload fields instead of attesting a denylist scan', async () => {
    const root = await temporaryRoot('beaver-eval-secret-');
    const unsafePayload = {
      ...completedOutcomePayload(),
      authorization: 'Basic YWRtaW46c2VjcmV0',
      sessionToken: 'opaque-session-value-123456789',
      passwordValue: 'hunter2',
    };
    await expect(
      writeSafeArtifact({
        rootDirectory: root,
        artifactType: 'deterministic-target-outcome',
        createdAt: CREATED_AT,
        payload: unsafePayload as never,
      }),
    ).rejects.toThrow();
  });

  it('detects content-addressed artifact tampering on read', async () => {
    const root = await temporaryRoot('beaver-eval-tamper-');
    const reference = await writeSafeArtifact({
      rootDirectory: root,
      artifactType: 'deterministic-target-outcome',
      createdAt: CREATED_AT,
      payload: completedOutcomePayload(),
    });
    const targetPath = path.join(root, 'sha256', `${reference.digest.slice(7)}.json`);
    await fs.writeFile(targetPath, '{}', 'utf8');

    await expect(
      readSafeArtifact(root, reference, DeterministicOutcomeArtifactPayloadV1Schema),
    ).rejects.toMatchObject({
      code: 'DIGEST_MISMATCH',
    });
  });

  it('rejects a symlinked content-address directory', async () => {
    if (process.platform === 'win32') return;
    const root = await temporaryRoot('beaver-eval-symlink-');
    const outside = await temporaryRoot('beaver-eval-symlink-outside-');
    await fs.symlink(outside, path.join(root, 'sha256'));

    await expect(
      writeSafeArtifact({
        rootDirectory: root,
        artifactType: 'deterministic-target-outcome',
        createdAt: CREATED_AT,
        payload: completedOutcomePayload(),
      }),
    ).rejects.toMatchObject({ code: 'UNSAFE_PATH' });
  });

  it('converges concurrent same-digest writes on one verified file', async () => {
    const root = await temporaryRoot('beaver-eval-concurrent-');
    const options = {
      rootDirectory: root,
      artifactType: 'deterministic-target-outcome',
      createdAt: CREATED_AT,
      payload: completedOutcomePayload(),
    } as const;
    const [first, second] = await Promise.all([
      writeSafeArtifact(options),
      writeSafeArtifact(options),
    ]);

    expect(first.digest).toBe(second.digest);
    await expect(
      readSafeArtifact(root, first, DeterministicOutcomeArtifactPayloadV1Schema),
    ).resolves.toBeDefined();
  });

  it('binds artifact identity, media type, and encryption label on read', async () => {
    const root = await temporaryRoot('beaver-eval-reference-');
    const reference = await writeSafeArtifact({
      rootDirectory: root,
      artifactType: 'deterministic-target-outcome',
      createdAt: CREATED_AT,
      payload: completedOutcomePayload(),
    });
    for (const relabelled of [
      { ...reference, artifactId: 'outcome-deadbeefdeadbeefdeadbeefdeadbeef' },
      { ...reference, mediaType: 'application/json' },
      { ...reference, encrypted: true },
    ]) {
      await expect(
        readSafeArtifact(root, relabelled, DeterministicOutcomeArtifactPayloadV1Schema),
      ).rejects.toMatchObject({ code: 'DIGEST_MISMATCH' });
    }
  });
});
