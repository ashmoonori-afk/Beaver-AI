import { describe, expect, it, vi } from 'vitest';

import type { RunInspection } from '@beaver-ai/core';

import { setColorOverride } from '../../render/colors.js';
import { runInspect, type InspectionService } from '../inspect.js';

function fixture(): RunInspection {
  return {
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
    run: { runId: 'run-1', status: 'RUNNING' },
    catalogs: [],
    routes: [],
    nodes: [],
    attempts: [],
    invocations: [],
    invocationSnapshots: [],
    prompts: [],
    contexts: [],
    evidenceBundles: [],
    verificationResults: [],
    reviewVerdicts: [],
    artifacts: [],
    effects: [],
    checkpoints: [],
    costs: [],
    usageObservations: [],
    invocationCostReceipts: [],
    costSummary: { costStatus: 'unavailable' },
    events: [],
    causation: [],
  } as unknown as RunInspection;
}

function service(value: RunInspection = fixture()): InspectionService {
  return {
    latestRunId: vi.fn().mockResolvedValue('run-1'),
    inspect: vi.fn().mockResolvedValue(value),
  };
}

describe('runInspect', () => {
  it('renders human and JSON from the same lossless canonical view', async () => {
    setColorOverride(false);
    const source = fixture();
    const inspectionService = service(source);
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    await expect(runInspect(['run-1'], { service: inspectionService })).resolves.toBe(0);
    const human = output.mock.calls.map((call) => String(call[0])).join('');
    output.mockClear();
    await expect(runInspect(['run-1', '--json'], { service: inspectionService })).resolves.toBe(0);
    const json = output.mock.calls
      .map((call) => String(call[0]))
      .join('')
      .trim();

    const humanProjection = human.slice(human.indexOf('projection:\n') + 'projection:\n'.length);
    expect(JSON.parse(humanProjection)).toEqual(JSON.parse(json));
    expect(JSON.parse(json)).toEqual(source);
    expect(inspectionService.inspect).toHaveBeenNthCalledWith(1, 'run-1');
    expect(inspectionService.inspect).toHaveBeenNthCalledWith(2, 'run-1');
    output.mockRestore();
  });

  it('requires exactly one run resource and never calls the observer for malformed input', async () => {
    const inspectionService = service();
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await expect(runInspect([], { service: inspectionService })).resolves.toBe(2);
    await expect(runInspect(['run-1', '--latest'], { service: inspectionService })).resolves.toBe(
      2,
    );
    await expect(
      runInspect(['run-1', '--section', 'secret'], { service: inspectionService }),
    ).resolves.toBe(2);
    expect(inspectionService.inspect).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('propagates observer failure as nonzero without manufacturing output', async () => {
    const inspectionService = service();
    vi.mocked(inspectionService.inspect).mockRejectedValueOnce(new Error('projection unavailable'));
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const error = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    await expect(runInspect(['run-1'], { service: inspectionService })).resolves.toBe(1);
    expect(output).not.toHaveBeenCalled();
    expect(error.mock.calls.map((call) => String(call[0])).join('')).toContain(
      'projection unavailable',
    );
    output.mockRestore();
    error.mockRestore();
  });
});
