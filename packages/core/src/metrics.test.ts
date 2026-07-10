import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { readMetrics, recordMetric } from './metrics.js';

let workdir: string;

beforeEach(() => {
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'beaver-metrics-'));
});

afterEach(() => {
  fs.rmSync(workdir, { recursive: true, force: true });
});

describe('recordMetric / readMetrics', () => {
  it('appends one JSONL row per event and reads them back', () => {
    recordMetric(workdir, {
      kr: 'KR1',
      runId: 'r-1',
      submittedAtMs: 100,
      confirmedAtMs: 350,
      deltaMs: 250,
    });
    recordMetric(workdir, {
      kr: 'KR2',
      runId: 'r-1',
      confirmedAtMs: 350,
      finishedAtMs: 1_350,
      deltaMs: 1_000,
      finalState: 'COMPLETED',
    });
    const all = readMetrics(workdir);
    expect(all).toHaveLength(2);
    expect(all[0]?.kr).toBe('KR1');
    expect(all[1]?.kr).toBe('KR2');
  });

  it('readMetrics returns [] when the file is missing', () => {
    expect(readMetrics(workdir)).toEqual([]);
  });

  it('records KR5 with usedPrdPath flag', () => {
    recordMetric(workdir, {
      kr: 'KR5',
      runId: 'r-1',
      finalState: 'COMPLETED',
      usedPrdPath: true,
    });
    const all = readMetrics(workdir);
    expect(all[0]).toMatchObject({ kr: 'KR5', usedPrdPath: true });
  });

  it('survives a non-existent .beaver/ by creating it on first call', () => {
    expect(fs.existsSync(path.join(workdir, '.beaver'))).toBe(false);
    recordMetric(workdir, {
      kr: 'KR5',
      runId: 'r-1',
      finalState: 'FAILED',
      usedPrdPath: false,
    });
    expect(fs.existsSync(path.join(workdir, '.beaver', 'metrics.jsonl'))).toBe(true);
  });
});
