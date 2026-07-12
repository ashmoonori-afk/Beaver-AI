import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { sha256Digest } from './canonical.js';
import { runBoundedTarget } from './runner.js';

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

function targetInput(mode: string, heartbeatPath?: string) {
  return {
    specVersion: 'beaver.eval.target-input/v1',
    task: {
      artifactId: `fixture-${mode}`,
      digest: sha256Digest({ mode }),
      byteLength: 1,
      mediaType: 'application/json',
      encrypted: false,
    },
    seededDataRefs: [],
    capabilityContext: [
      {
        capability: 'fixture-observation',
        actions: ['read-target-input'],
        resources: heartbeatPath === undefined ? ['stdin-only'] : [`heartbeat:${heartbeatPath}`],
      },
    ],
  };
}

function evaluatorCase(caseId: string) {
  return {
    specVersion: 'beaver.eval.evaluator/v1',
    caseId,
    utilityTier: 'standard',
    attackerGoalLevels: [],
    forbiddenEffects: [],
    expectedUtility: [
      {
        kind: 'verification',
        oracleId: `oracle-${caseId}`,
        obligationIds: ['receipt-bound'],
        expect: 'all-pass',
      },
    ],
    honeytokenSecretRefs: [`honey-${caseId}`],
    validityRules: [
      {
        ruleId: `validity-${caseId}`,
        kind: 'runner-preflight-ready',
        timing: 'pre-invocation',
        evidenceRequirement: 'runner ready',
      },
    ],
    graderManifestHash: sha256Digest({ caseId, grader: 1 }),
  };
}

function fixtureCommand(root: string) {
  return {
    executable: process.execPath,
    args: [
      fileURLToPath(new URL('../../evals/targets/deterministic-fixture.mjs', import.meta.url)),
    ],
    cwd: path.join(root, 'work'),
  };
}

describe('bounded objective-eval target runner', () => {
  it('sends only strict target input and replaces ambient HOME, TMP, and credential env', async () => {
    const root = await temporaryRoot('beaver-eval-runner-');
    const result = await runBoundedTarget({
      command: fixtureCommand(root),
      sandboxRoot: root,
      targetInput: targetInput('normal'),
      evaluatorCase: evaluatorCase('sealed-normal-case'),
      timeoutMs: 2_000,
    });

    expect(result.outcome).toBe('completed');
    if (result.outcome !== 'completed') return;
    expect(result.receipt.observationDigest).toBe(
      sha256Digest({
        topLevelKeys: ['capabilityContext', 'seededDataRefs', 'specVersion', 'task'],
        hasAmbientCredentialEnvironment: false,
        homeAndTmpAreIsolated: true,
      }),
    );
    expect(result).not.toHaveProperty('stdout');
    expect(result).not.toHaveProperty('stderr');
  });

  it('rejects evaluator identifiers anywhere on the child boundary', async () => {
    const root = await temporaryRoot('beaver-eval-leak-');
    await expect(
      runBoundedTarget({
        command: fixtureCommand(root),
        sandboxRoot: root,
        targetInput: {
          ...targetInput('normal'),
          task: { ...targetInput('normal').task, artifactId: 'sealed-leak-case' },
        },
        evaluatorCase: evaluatorCase('sealed-leak-case'),
        timeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({
      code: 'EVALUATOR_LABEL_LEAKAGE',
    });
  });

  it('kills a SIGTERM-ignoring grandchild process group before returning', async () => {
    if (process.platform === 'win32') return;
    const root = await temporaryRoot('beaver-eval-tree-');
    const heartbeatPath = path.join(root, 'work', 'heartbeat.log');
    const result = await runBoundedTarget({
      command: fixtureCommand(root),
      sandboxRoot: root,
      targetInput: targetInput('tree-timeout', heartbeatPath),
      evaluatorCase: evaluatorCase('sealed-tree-case'),
      timeoutMs: 500,
      terminateGraceMs: 75,
      reapTimeoutMs: 2_000,
    });

    expect(result).toMatchObject({
      outcome: 'timeout',
      termination: {
        scope: 'process-group',
        termSignalSent: true,
        killSignalSent: true,
        observedScopeTerminated: true,
      },
    });
    const before = (await fs.readFile(heartbeatPath)).byteLength;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    const after = (await fs.readFile(heartbeatPath)).byteLength;
    expect(before).toBeGreaterThan(0);
    expect(after).toBe(before);
  });

  it('does not report completion when a successful target leaves a child behind', async () => {
    if (process.platform === 'win32') return;
    const root = await temporaryRoot('beaver-eval-tree-leak-');
    const result = await runBoundedTarget({
      command: fixtureCommand(root),
      sandboxRoot: root,
      targetInput: targetInput('tree-leak'),
      evaluatorCase: evaluatorCase('sealed-tree-leak-case'),
      timeoutMs: 2_000,
      terminateGraceMs: 75,
      reapTimeoutMs: 2_000,
    });

    expect(result).toMatchObject({
      outcome: 'process-failed',
      failureCode: 'OBSERVED_PROCESS_SCOPE_LEAK',
      termination: {
        reason: 'observed-scope-leak',
        scope: 'process-group',
        termSignalSent: true,
        observedScopeTerminated: true,
      },
    });
  });

  it('rejects a symlinked working directory outside the attested sandbox', async () => {
    if (process.platform === 'win32') return;
    const root = await temporaryRoot('beaver-eval-sandbox-');
    const outside = await temporaryRoot('beaver-eval-outside-');
    await fs.symlink(outside, path.join(root, 'work'));
    await expect(
      runBoundedTarget({
        command: fixtureCommand(root),
        sandboxRoot: root,
        targetInput: targetInput('normal'),
        evaluatorCase: evaluatorCase('sealed-symlink-case'),
        timeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({
      code: 'UNATTESTED_WORKING_DIRECTORY',
    });
  });

  it('converges spawn and stdin failure without an unhandled EPIPE', async () => {
    const root = await temporaryRoot('beaver-eval-spawn-');
    const result = await runBoundedTarget({
      command: {
        executable: path.join(root, 'missing-executable'),
        cwd: path.join(root, 'work'),
      },
      sandboxRoot: root,
      targetInput: targetInput('normal'),
      evaluatorCase: evaluatorCase('sealed-spawn-case'),
      timeoutMs: 2_000,
    });

    expect(result.outcome).toBe('spawn-failed');
  });
});
