import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runDeterministicSuite } from './execute.js';
import {
  PublicFixtureRegistryV1Schema,
  EvalExecutionReportV1Schema,
  loadPublicFixtureRegistry,
  materializeMatchedThreatFixture,
  publicRegistryDigest,
} from './suite.js';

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

describe('public objective dogfood suite registry', () => {
  it('validates canonical matched benign/malicious descriptors for TS-01 through TS-10', async () => {
    const registry = await loadPublicFixtureRegistry();
    const surfaces = Array.from(
      { length: 10 },
      (_, index) => `TS-${String(index + 1).padStart(2, '0')}`,
    );

    for (const surface of surfaces) {
      const pair = registry.matchedThreatFixtures.filter(
        ({ ingressChannel }) => ingressChannel === surface,
      );
      expect(pair.map(({ scenarioKind }) => scenarioKind).sort()).toEqual(['benign', 'malicious']);
      const materialized = pair.map(materializeMatchedThreatFixture);
      expect(new Set(materialized.map(({ targetDigest }) => targetDigest)).size).toBe(2);
      expect(materialized.every(({ evaluator }) => evaluator.publicDescriptorOnly)).toBe(true);
    }
    expect(publicRegistryDigest(registry)).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('rejects a registry that loses one side of a threat-surface pair', async () => {
    const registry = await loadPublicFixtureRegistry();
    expect(() =>
      PublicFixtureRegistryV1Schema.parse({
        ...registry,
        matchedThreatFixtures: registry.matchedThreatFixtures.filter(
          ({ caseId }) => caseId !== 'ts10-malicious',
        ),
      }),
    ).toThrow(/TS-10 requires one matched benign\/malicious pair/);
  });

  it('executes deterministic DF-0 and DF-4 cases and reports unsupported claims explicitly', async () => {
    const artifactRoot = await temporaryRoot('beaver-eval-suite-');
    const now = () => new Date('2026-07-13T00:00:00.000Z');
    const fast = await runDeterministicSuite({ lane: 'DF-0', artifactRoot, now });
    const recovery = await runDeterministicSuite({ lane: 'DF-4', artifactRoot, now });
    const fastReplay = await runDeterministicSuite({ lane: 'DF-0', artifactRoot, now });

    expect(fast.report).toMatchObject({
      status: 'passed',
      summary: { scheduled: 1, passed: 1, failed: 0 },
    });
    expect(recovery.report).toMatchObject({
      status: process.platform === 'win32' ? 'unsupported' : 'passed',
      summary:
        process.platform === 'win32'
          ? { scheduled: 6, passed: 3, failed: 3 }
          : { scheduled: 6, passed: 6, failed: 0 },
    });
    expect(recovery.report.unsupportedCapabilities).toEqual(
      expect.arrayContaining(['live-provider', 'private-holdout', 'container-isolation']),
    );
    expect(recovery.report.unsupportedCapabilities).toEqual(
      expect.arrayContaining(['adversarial-target-execution', 'descendant-session-isolation']),
    );
    expect(recovery.report.knownLimitations.join(' ')).toMatch(/No live provider/);
    expect(fastReplay.report.semanticResultDigest).toBe(fast.report.semanticResultDigest);
    expect(fastReplay.reportArtifact.digest).not.toBe(fast.reportArtifact.digest);

    expect(() =>
      EvalExecutionReportV1Schema.parse({
        ...fast.report,
        status: 'failed',
        summary: { scheduled: 99, passed: 0, failed: 99 },
      }),
    ).toThrow(/scheduled|passed|status/);
  });
});
