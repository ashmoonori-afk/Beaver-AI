#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.resolve(HERE, '..', 'dist');
const NODE = path.join(DIST, process.platform === 'win32' ? 'node.exe' : 'node');
const BIN = path.join(DIST, 'bin.mjs');

function runSuite(root, suiteId, expectedLane, expectedCases) {
  const result = spawnSync(
    NODE,
    [BIN, 'eval', suiteId, '--artifact-root', path.join(root, suiteId), '--json'],
    {
      encoding: 'utf8',
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
      timeout: 30_000,
    },
  );
  if (result.status !== 0) {
    throw new Error(`bundled eval ${suiteId} failed with status ${String(result.status)}`);
  }
  const report = JSON.parse(result.stdout.trim());
  if (
    report?.suiteId !== suiteId ||
    report?.lane !== expectedLane ||
    report?.status !== 'passed' ||
    report?.runnerFixturesOnly !== true ||
    report?.summary?.scheduled !== expectedCases ||
    !/^sha256:[a-f0-9]{64}$/.test(report?.reportDigest ?? '') ||
    !/^sha256:[a-f0-9]{64}$/.test(report?.semanticResultDigest ?? '')
  ) {
    throw new Error(`bundled eval ${suiteId} returned an invalid metadata projection`);
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-eval-bundle-smoke-'));
try {
  runSuite(root, 'boundary', 'DF-0', 1);
  runSuite(root, 'boundary-recovery', 'DF-4', 6);
  process.stdout.write('[eval-bundle-smoke] boundary and boundary-recovery passed\n');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
